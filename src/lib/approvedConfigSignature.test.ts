import { describe, expect, it } from "vitest";
import {
  APPROVED_CONFIG_SIGNED_FIELDS,
  computeApprovedConfigSignature,
  getApprovedConfigHmacKey,
  verifyBusinessSignature,
  type SignedBusinessRow,
  getOperatorScriptHmacKey,
} from "./approvedConfigSignature";

const REAL_KEY = "3f7a1c9e5b2d8460fa1b3c5d7e9f0a2b4c6d8e0f1a3b5c7d9e0f2a4b6c8d0e1f";

function row(overrides: Partial<SignedBusinessRow> = {}): SignedBusinessRow & { approved_config_signature: string | null } {
  return {
    business_id: "11111111-1111-4111-8111-111111111111",
    greeting: "Thank you for calling, this is an automated assistant.",
    notification_recipient_phone: "+15555550100",
    notification_recipient_email: "owner@example.com",
    notification_channels: ["sms"],
    store_transcripts: false,
    store_recordings: false,
    store_summaries: false,
    agent_id: "agent_test",
    approved_agent_version_id: "agtvrsn_1",
    approved_agent_environment: "production",
    previous_approved_agent_version_id: null,
    approved_agent_version_armed_at: null,
    frontdoor_number: null,
    phone_number: "+15555550100",
    data_retention_days: 90,
    identifies_as_automated_assistant: true,
    required_automated_disclosure_phrase: "automated assistant",
    calls_recorded: false,
    recording_legal_review_confirmed: false,
    approved_config_signature: null,
    ...overrides,
  };
}

describe("computeApprovedConfigSignature / verifyBusinessSignature", () => {
  it("a signed row verifies", () => {
    const r = row();
    r.approved_config_signature = computeApprovedConfigSignature(r, REAL_KEY);
    expect(verifyBusinessSignature(r, REAL_KEY)).toEqual({ ok: true });
  });

  it("an unsigned row is 'unsigned'", () => {
    expect(verifyBusinessSignature(row(), REAL_KEY)).toEqual({ ok: false, reason: "unsigned" });
  });

  it("EVERY covered field's tampering invalidates the signature", () => {
    for (const field of APPROVED_CONFIG_SIGNED_FIELDS) {
      const r = row();
      r.approved_config_signature = computeApprovedConfigSignature(r, REAL_KEY);
      const tampered = { ...r };
      const value = tampered[field];
      if (typeof value === "boolean" || value === null) {
        (tampered as Record<string, unknown>)[field] = !(value ?? false);
      } else if (typeof value === "number") {
        (tampered as Record<string, unknown>)[field] = value + 1;
      } else if (Array.isArray(value)) {
        (tampered as Record<string, unknown>)[field] = [...value, "email"];
      } else {
        (tampered as Record<string, unknown>)[field] = `${value}x`;
      }
      expect(verifyBusinessSignature(tampered, REAL_KEY), `field ${field}`).toEqual({
        ok: false,
        reason: "invalid",
      });
    }
  });

  it("a signature cannot be transplanted onto another business (business_id bound)", () => {
    const a = row();
    a.approved_config_signature = computeApprovedConfigSignature(a, REAL_KEY);
    const b = { ...a, business_id: "22222222-2222-4222-8222-222222222222" };
    expect(verifyBusinessSignature(b, REAL_KEY)).toEqual({ ok: false, reason: "invalid" });
  });

  it("verification fails under a different key (env key is the trust root)", () => {
    const r = row();
    r.approved_config_signature = computeApprovedConfigSignature(r, REAL_KEY);
    const otherKey = "9e8d7c6b5a4938271605f4e3d2c1b0a99e8d7c6b5a4938271605f4e3d2c1b0a9";
    expect(verifyBusinessSignature(r, otherKey)).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("getOperatorScriptHmacKey (review pass 16, #5)", () => {
  it("refuses the development fallback against a non-local database, allows it locally, and passes a real key through", () => {
    expect(() => getOperatorScriptHmacKey({ APP_MODE: "development", SUPABASE_URL: "https://unxlqssqoubhtvkdrsll.supabase.co" } as NodeJS.ProcessEnv)).toThrow(/refusing to sign a real businesses row/);
    expect(getOperatorScriptHmacKey({ APP_MODE: "development", SUPABASE_URL: "http://127.0.0.1:54321" } as NodeJS.ProcessEnv)).toBe("development-only-approved-config-key");
    expect(getOperatorScriptHmacKey({ APP_MODE: "development", SUPABASE_URL: "https://unxlqssqoubhtvkdrsll.supabase.co", APPROVED_CONFIG_HMAC_KEY: REAL_KEY } as NodeJS.ProcessEnv)).toBe(REAL_KEY);
  });
});

describe("getApprovedConfigHmacKey", () => {
  it("accepts 64-hex keys and rejects weak/short ones", () => {
    expect(getApprovedConfigHmacKey({ APPROVED_CONFIG_HMAC_KEY: REAL_KEY, APP_MODE: "production" } as NodeJS.ProcessEnv)).toBe(REAL_KEY);
    expect(() => getApprovedConfigHmacKey({ APPROVED_CONFIG_HMAC_KEY: "0".repeat(64), APP_MODE: "production" } as NodeJS.ProcessEnv)).toThrow(/placeholder|Invalid/);
    expect(() => getApprovedConfigHmacKey({ APPROVED_CONFIG_HMAC_KEY: "tooshort", APP_MODE: "production" } as NodeJS.ProcessEnv)).toThrow(/Invalid/);
  });

  it("requires the key in gated environments and falls back only in dev/test", () => {
    expect(() => getApprovedConfigHmacKey({ APP_MODE: "production" } as NodeJS.ProcessEnv)).toThrow(/required/);
    // Review pass 15: config.ts lower-cases APP_MODE, so "Production"
    // is fully gated there — the key gate must agree, never fall back.
    expect(() => getApprovedConfigHmacKey({ APP_MODE: "Production" } as NodeJS.ProcessEnv)).toThrow(/required/);
    expect(() => getApprovedConfigHmacKey({ APP_MODE: " STAGING " } as NodeJS.ProcessEnv)).toThrow(/required/);
    expect(getApprovedConfigHmacKey({ APP_MODE: "development" } as NodeJS.ProcessEnv)).toBe(
      "development-only-approved-config-key"
    );
  });
});
