import { describe, it, expect } from "vitest";
import { checkTwilioBalance, TWILIO_BALANCE_ALERT_BELOW_USD } from "./twilioBalance";
import { composeDriftAlertSms, mergeSignatureCensus } from "./agentDriftAlert";

const creds = { accountSid: "ACtest", apiKeySid: "SKtest", apiKeySecret: "secret" };
function fakeFetch(status: number, body: unknown): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    expect(String(url)).toBe("https://api.twilio.com/2010-04-01/Accounts/ACtest/Balance.json");
    expect((init?.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from("SKtest:secret").toString("base64")}`);
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
}

describe("checkTwilioBalance (2026-10-11)", () => {
  it("a healthy balance is not a problem", async () => {
    const r = await checkTwilioBalance({ ...creds, fetchImpl: fakeFetch(200, { balance: "19.65747", currency: "USD" }) });
    expect(r).toEqual({ problems: [], balance: 19.65747 });
  });

  it("below the threshold is a problem naming the amount", async () => {
    const r = await checkTwilioBalance({ ...creds, fetchImpl: fakeFetch(200, { balance: "2.38638", currency: "USD" }) });
    expect("problems" in r && r.problems).toHaveLength(1);
    if ("problems" in r) expect(r.problems[0]).toContain("Twilio balance is $2.39 (below $10)");
    expect(TWILIO_BALANCE_ALERT_BELOW_USD).toBe(10);
  });

  it("exactly at the threshold is fine; a cent under is not", async () => {
    expect(await checkTwilioBalance({ ...creds, fetchImpl: fakeFetch(200, { balance: "10.00" }) })).toEqual({ problems: [], balance: 10 });
    const under = await checkTwilioBalance({ ...creds, fetchImpl: fakeFetch(200, { balance: "9.99" }) });
    expect("problems" in under && under.problems.length).toBe(1);
  });

  it("a suspended account is reported as a problem, not a check error", async () => {
    const r = await checkTwilioBalance({
      ...creds,
      fetchImpl: fakeFetch(401, { code: 20003, message: "authentication failed, account ACtest with status 4 is not active", status: 401 }),
    });
    expect("problems" in r).toBe(true);
    if ("problems" in r) expect(r.problems[0]).toMatch(/^Twilio account is SUSPENDED/);
  });

  it("bad credentials and missing env are check errors", async () => {
    const r = await checkTwilioBalance({ ...creds, fetchImpl: fakeFetch(401, { code: 20003, message: "Authenticate" }) });
    expect(r).toEqual({ error: "Twilio balance check failed: HTTP 401 — Authenticate" });
    expect("error" in (await checkTwilioBalance({ accountSid: null, apiKeySid: "x", apiKeySecret: "y" }))).toBe(true);
  });

  it("an unreadable balance is a check error, never a silent pass", async () => {
    const r = await checkTwilioBalance({ ...creds, fetchImpl: fakeFetch(200, { currency: "USD" }) });
    expect("error" in r).toBe(true);
  });

  it("the operator text for a balance-only problem says what to do, not 'agent drift'", async () => {
    const low = await checkTwilioBalance({ ...creds, fetchImpl: fakeFetch(200, { balance: "4.10" }) });
    const merged = mergeSignatureCensus({ status: "ok" }, "error" in low ? low : { problems: low.problems });
    expect(merged.status).toBe("mismatch");
    if (merged.status === "ok") return;
    const sms = composeDriftAlertSms({ result: merged, businessNames: new Map(), now: new Date("2026-10-11T12:30:00Z") });
    expect(sms).toContain("Chosen Calls ALERT (2026-10-11 12:30 UTC)");
    expect(sms).toContain("Twilio balance is $4.10");
    expect(sms).not.toContain("ElevenLabs");
    expect(sms).not.toContain("DRIFT");
  });

  it("a balance problem alongside real agent drift keeps the drift wording and lists both", async () => {
    const merged = mergeSignatureCensus(
      { status: "mismatch", problems: ["business b-1: ElevenLabs record_voice is true"] },
      { problems: ["Twilio balance is $4.10 (below $10) — add funds"] }
    );
    if (merged.status === "ok") throw new Error("unexpected");
    const sms = composeDriftAlertSms({ result: merged, businessNames: new Map(), now: new Date("2026-10-11T12:30:00Z") });
    expect(sms).toContain("DRIFT ALERT");
    expect(sms).toContain("Twilio balance is $4.10");
  });
});
