import { beforeEach, describe, expect, it } from "vitest";
import {
  CANONICAL_CONSENT_TEXT,
  CONSENT_FORM_ORIGIN,
  collapseWhitespace,
  consentRateLimitExceeded,
  originRejected,
  rateLimitClientIp,
  resetConsentRateLimitForTests,
  validateConsentSubmission,
  validateVerifyRequest,
  verificationStartCapExceeded,
  verifyAttemptLimitExceeded,
} from "./publicConsent";

const validBody = {
  business_name: "Checkmate Group",
  contact_name: "Bo Example",
  mobile_number: "+15551234567",
  consent_text: CANONICAL_CONSENT_TEXT,
  sms_consent: true,
};

describe("validateConsentSubmission", () => {
  it("accepts a valid submission and normalizes fields", () => {
    const result = validateConsentSubmission({
      ...validBody,
      business_name: "  Checkmate   Group ",
      mobile_number: "(555) 123-4567",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.submission.businessName).toBe("Checkmate Group");
      expect(result.submission.mobileNumber).toBe("+15551234567");
      expect(result.submission.consentText).toBe(CANONICAL_CONSENT_TEXT);
    }
  });

  it("accepts the consent text with rendered-page whitespace (newlines, doubled spaces)", () => {
    const rendered = CANONICAL_CONSENT_TEXT.replace(/ /g, (m, i) => (i % 40 === 0 ? "\n  " : m));
    const result = validateConsentSubmission({ ...validBody, consent_text: rendered });
    expect(result.ok).toBe(true);
  });

  it("rejects consent text that differs from the approved disclosure", () => {
    const result = validateConsentSubmission({
      ...validBody,
      consent_text: CANONICAL_CONSENT_TEXT.replace("STOP", "UNSUBSCRIBE"),
    });
    expect(result.ok).toBe(false);
    if (!result.ok && "error" in result) {
      expect(result.error).toContain("approved disclosure");
    }
  });

  it("accepts a declined-consent signup (box unchecked) as a contact record with no consent text", () => {
    const result = validateConsentSubmission({ ...validBody, sms_consent: false, consent_text: "" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.submission.smsConsent).toBe(false);
      expect(result.submission.consentText).toBeNull();
    }
  });

  it("a declined signup also validates when consent_text is omitted entirely", () => {
    const withoutText: Record<string, unknown> = { ...validBody, sms_consent: false };
    delete withoutText.consent_text;
    const result = validateConsentSubmission(withoutText);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.submission.smsConsent).toBe(false);
  });

  it("rejects a contradictory submission: no consent but consent text present", () => {
    const result = validateConsentSubmission({ ...validBody, sms_consent: false });
    expect(result.ok).toBe(false);
    if (!result.ok && "error" in result) {
      expect(result.error).toContain("must be empty when sms_consent is false");
    }
  });

  it("rejects a missing or non-boolean consent flag — consent state is never inferred", () => {
    const withoutFlag: Record<string, unknown> = { ...validBody };
    delete withoutFlag.sms_consent;
    expect(validateConsentSubmission(withoutFlag).ok).toBe(false);
    expect(validateConsentSubmission({ ...validBody, sms_consent: "true" }).ok).toBe(false);
    expect(validateConsentSubmission({ ...validBody, sms_consent: 1 }).ok).toBe(false);
  });

  it("a checked box still requires the exact approved disclosure text", () => {
    expect(validateConsentSubmission({ ...validBody, sms_consent: true, consent_text: "" }).ok).toBe(false);
  });

  it("rejects an unnormalizable phone number", () => {
    const result = validateConsentSubmission({ ...validBody, mobile_number: "555-123" });
    expect(result.ok).toBe(false);
  });

  it("rejects missing names and non-object bodies", () => {
    expect(validateConsentSubmission({ ...validBody, business_name: "  " }).ok).toBe(false);
    expect(validateConsentSubmission({ ...validBody, contact_name: undefined }).ok).toBe(false);
    expect(validateConsentSubmission(null).ok).toBe(false);
    expect(validateConsentSubmission("string").ok).toBe(false);
    expect(validateConsentSubmission([validBody]).ok).toBe(false);
  });

  it("rejects oversized fields", () => {
    expect(validateConsentSubmission({ ...validBody, business_name: "x".repeat(201) }).ok).toBe(false);
    expect(
      validateConsentSubmission({ ...validBody, consent_text: CANONICAL_CONSENT_TEXT + "x".repeat(1000) }).ok
    ).toBe(false);
  });

  it("silently drops honeypot submissions without an error message", () => {
    const result = validateConsentSubmission({ ...validBody, website: "https://spam.example.com" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect("silentDrop" in result && result.silentDrop).toBe(true);
      expect("error" in result).toBe(false);
    }
  });
});

describe("consentRateLimitExceeded", () => {
  beforeEach(() => {
    resetConsentRateLimitForTests();
  });

  it("allows five submissions per hour per IP, then blocks the sixth", () => {
    const now = 1_000_000_000;
    for (let i = 0; i < 5; i++) {
      expect(consentRateLimitExceeded("1.2.3.4", now + i)).toBe(false);
    }
    expect(consentRateLimitExceeded("1.2.3.4", now + 10)).toBe(true);
    // A different IP is unaffected.
    expect(consentRateLimitExceeded("5.6.7.8", now + 10)).toBe(false);
  });

  it("frees the slot after the window slides past old submissions", () => {
    const now = 1_000_000_000;
    for (let i = 0; i < 5; i++) {
      expect(consentRateLimitExceeded("1.2.3.4", now + i)).toBe(false);
    }
    expect(consentRateLimitExceeded("1.2.3.4", now + 60 * 60 * 1000 + 100)).toBe(false);
  });
});

describe("originRejected", () => {
  it("rejects a present-but-wrong Origin", () => {
    expect(originRejected("https://evil.example.com")).toBe(true);
    expect(originRejected("https://checkmate-legal-the-estates.vercel.app.evil.com")).toBe(true);
  });

  it("allows the form origin and absent Origin (non-browser clients)", () => {
    expect(originRejected(CONSENT_FORM_ORIGIN)).toBe(false);
    expect(originRejected(undefined)).toBe(false);
    expect(originRejected("")).toBe(false);
  });

  it("allows every allowlisted origin — real domain, www, and vercel fallback", () => {
    expect(originRejected("https://chosencalls.com")).toBe(false);
    expect(originRejected("https://www.chosencalls.com")).toBe(false);
    expect(originRejected("https://checkmate-legal-the-estates.vercel.app")).toBe(false);
    // Lookalikes still rejected
    expect(originRejected("https://chosencalls.com.evil.example")).toBe(true);
    expect(originRejected("http://chosencalls.com")).toBe(true);
  });
});

describe("rateLimitClientIp", () => {
  it("uses the rightmost X-Forwarded-For entry — client-prepended fakes are ignored", () => {
    expect(rateLimitClientIp("6.6.6.6, 7.7.7.7, 203.0.113.9", "10.0.0.1")).toBe("203.0.113.9");
    expect(rateLimitClientIp("203.0.113.9", "10.0.0.1")).toBe("203.0.113.9");
  });

  it("handles array headers by taking the last header's last entry", () => {
    expect(rateLimitClientIp(["6.6.6.6", "7.7.7.7, 203.0.113.9"], "10.0.0.1")).toBe("203.0.113.9");
  });

  it("falls back to the socket address when the header is absent or empty", () => {
    expect(rateLimitClientIp(undefined, "10.0.0.1")).toBe("10.0.0.1");
    expect(rateLimitClientIp("", "10.0.0.1")).toBe("10.0.0.1");
    expect(rateLimitClientIp("  ,  ", "10.0.0.1")).toBe("10.0.0.1");
  });
});

describe("validateVerifyRequest", () => {
  it("accepts a UUID consent_id and a 4-8 digit code", () => {
    const result = validateVerifyRequest({ consent_id: "d5fffa9b-aa04-4401-9e94-801474c26fde", code: " 123456 " });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.code).toBe("123456");
  });

  it("rejects malformed ids, codes, and bodies", () => {
    expect(validateVerifyRequest({ consent_id: "not-a-uuid", code: "123456" }).ok).toBe(false);
    expect(validateVerifyRequest({ consent_id: "d5fffa9b-aa04-4401-9e94-801474c26fde", code: "12ab56" }).ok).toBe(false);
    expect(validateVerifyRequest({ consent_id: "d5fffa9b-aa04-4401-9e94-801474c26fde", code: "123" }).ok).toBe(false);
    expect(validateVerifyRequest(null).ok).toBe(false);
  });
});

describe("verification start cap and attempt limit", () => {
  beforeEach(() => {
    resetConsentRateLimitForTests();
  });

  it("caps verification starts per day and resets on a new day", () => {
    const day1 = new Date("2026-08-24T10:00:00Z");
    for (let i = 0; i < 100; i++) {
      expect(verificationStartCapExceeded(day1)).toBe(false);
    }
    expect(verificationStartCapExceeded(day1)).toBe(true);
    expect(verificationStartCapExceeded(new Date("2026-08-25T00:01:00Z"))).toBe(false);
  });

  it("allows 15 code attempts per hour per IP", () => {
    const now = 1_000_000_000;
    for (let i = 0; i < 15; i++) {
      expect(verifyAttemptLimitExceeded("1.2.3.4", now + i)).toBe(false);
    }
    expect(verifyAttemptLimitExceeded("1.2.3.4", now + 20)).toBe(true);
    expect(verifyAttemptLimitExceeded("5.6.7.8", now + 20)).toBe(false);
  });
});

describe("collapseWhitespace", () => {
  it("collapses runs of whitespace and trims", () => {
    expect(collapseWhitespace("  a\n\n b\tc  ")).toBe("a b c");
  });
});
