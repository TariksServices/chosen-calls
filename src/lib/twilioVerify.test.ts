import { describe, expect, it } from "vitest";
import { checkSmsVerification, startSmsVerification } from "./twilioVerify";

const env = {
  TWILIO_API_KEY_SID: "SKtest",
  TWILIO_API_KEY_SECRET: "secret",
  TWILIO_VERIFY_SERVICE_SID: "VAtest",
} as NodeJS.ProcessEnv;

function fetchReturning(status: number, body: unknown) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const impl = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return { status, text: async () => JSON.stringify(body) };
  };
  return { impl, calls };
}

describe("startSmsVerification", () => {
  it("posts to the Verify service and succeeds on 2xx", async () => {
    const { impl, calls } = fetchReturning(201, { status: "pending" });
    const result = await startSmsVerification("+15551234567", env, impl);
    expect(result.ok).toBe(true);
    expect(calls[0].url).toBe("https://verify.twilio.com/v2/Services/VAtest/Verifications");
    expect(String(calls[0].init?.body)).toContain("Channel=sms");
  });

  it("fails with the Twilio message on error status", async () => {
    const { impl } = fetchReturning(400, { message: "Invalid parameter `To`" });
    const result = await startSmsVerification("+15551234567", env, impl);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("Invalid parameter");
  });

  it("fails clearly when configuration is missing", async () => {
    const { impl, calls } = fetchReturning(201, {});
    const result = await startSmsVerification("+15551234567", {} as NodeJS.ProcessEnv, impl);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("TWILIO_VERIFY_SERVICE_SID");
    expect(calls.length).toBe(0);
  });

  it("fails on network errors without throwing", async () => {
    const impl = async () => {
      throw new Error("connect ECONNREFUSED");
    };
    const result = await startSmsVerification("+15551234567", env, impl);
    expect(result.ok).toBe(false);
  });
});

describe("checkSmsVerification", () => {
  it("maps status approved to approved:true", async () => {
    const { impl } = fetchReturning(200, { status: "approved" });
    const result = await checkSmsVerification("+15551234567", "123456", env, impl);
    expect(result).toEqual({ ok: true, approved: true });
  });

  it("maps status pending (wrong code) to approved:false", async () => {
    const { impl } = fetchReturning(200, { status: "pending" });
    const result = await checkSmsVerification("+15551234567", "000000", env, impl);
    expect(result).toEqual({ ok: true, approved: false });
  });

  it("maps an expired/never-started verification (Twilio 404) to approved:false", async () => {
    const { impl } = fetchReturning(404, {
      message: "The requested resource /Services/VAtest/VerificationCheck was not found",
    });
    const result = await checkSmsVerification("+15551234567", "123456", env, impl);
    expect(result).toEqual({ ok: true, approved: false });
  });

  it("surfaces transport failures as not-ok", async () => {
    const { impl } = fetchReturning(500, { message: "Internal server error" });
    const result = await checkSmsVerification("+15551234567", "123456", env, impl);
    expect(result.ok).toBe(false);
  });
});
