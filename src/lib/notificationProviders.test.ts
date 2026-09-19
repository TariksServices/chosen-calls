import { describe, it, expect, vi } from "vitest";
import {
  createTwilioSmsProvider,
  createSendGridEmailProvider,
  resolveConfiguredProviders,
  hashIdempotencyKey,
  boundSmsBody,
  MAX_SMS_BODY_CHARS,
  SMS_OPT_OUT_LINE,
  smsStatusCallbackUrl,
  toGsmSafePunctuation,
} from "./notificationProviders";

const TWILIO_ENV = {
  TWILIO_ACCOUNT_SID: "ACxxxx",
  TWILIO_API_KEY_SID: "SKtestkey",
  TWILIO_API_KEY_SECRET: "testsecret",
  TWILIO_PHONE_NUMBER: "+15550009999",
} as NodeJS.ProcessEnv;

const SENDGRID_ENV = {
  SENDGRID_API_KEY: "SG.key",
  SENDGRID_FROM_EMAIL: "notify@checkmategroup.example.com",
} as NodeJS.ProcessEnv;

function mockFetch(status: number, body: unknown, headers: Record<string, string> = {}) {
  return vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
    json: async () => body,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
  })) as unknown as typeof fetch;
}

const signal = new AbortController().signal;

describe("createTwilioSmsProvider", () => {
  it("posts to the Messages endpoint with Basic auth and the configured From number", async () => {
    const fetchImpl = mockFetch(201, { sid: "SMabc" });
    const provider = createTwilioSmsProvider(TWILIO_ENV, fetchImpl);
    const result = await provider.send({ to: "+15555550100", body: "hello", idempotencyKey: "k", signal });

    expect(result).toEqual({ ok: true, providerMessageId: "SMabc" });
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.twilio.com/2010-04-01/Accounts/ACxxxx/Messages.json");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      // Authenticates as the API key (SID:Secret) — the Account SID only
      // addresses the URL (2026-08-18 API-key switch).
      `Basic ${Buffer.from("SKtestkey:testsecret").toString("base64")}`
    );
    expect(String(init.body)).toContain("From=%2B15550009999");
    expect(String(init.body)).toContain("To=%2B15555550100");
    expect(init.signal).toBe(signal);
  });

  it("requests a delivery receipt at PUBLIC_BASE_URL + the receiver path, and none when unset (2026-09-11)", async () => {
    const withUrl = mockFetch(201, { sid: "SMabc" });
    await createTwilioSmsProvider({ ...TWILIO_ENV, PUBLIC_BASE_URL: "https://example.onrender.com" } as NodeJS.ProcessEnv, withUrl).send({ to: "+15555550100", body: "hello", idempotencyKey: "k", signal });
    const [, init] = (withUrl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(new URLSearchParams(String(init.body)).get("StatusCallback")).toBe("https://example.onrender.com/webhooks/twilio-sms-status");

    const without = mockFetch(201, { sid: "SMabc" });
    await createTwilioSmsProvider(TWILIO_ENV, without).send({ to: "+15555550100", body: "hello", idempotencyKey: "k", signal });
    const [, init2] = (without as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(new URLSearchParams(String(init2.body)).has("StatusCallback")).toBe(false);

    // A value Twilio would sign differently is refused at construction.
    expect(() => smsStatusCallbackUrl({ PUBLIC_BASE_URL: "https://example.onrender.com/" } as NodeJS.ProcessEnv)).toThrow(/bare https origin/);
    expect(() => smsStatusCallbackUrl({ PUBLIC_BASE_URL: "http://example.onrender.com" } as NodeJS.ProcessEnv)).toThrow(/bare https origin/);
    expect(smsStatusCallbackUrl({} as NodeJS.ProcessEnv)).toBeNull();
  });

  it("maps our non-GSM punctuation so a text is not forced into UCS-2 (2026-09-11)", () => {
    expect(toGsmSafePunctuation("Next: call — now… \u201Cquoted\u201D \u2018x\u2019 \u26A0\uFE0F Caller WITHDREW")).toBe(
      "Next: call - now... \"quoted\" 'x' WARNING: Caller WITHDREW"
    );
    // A caller's accented name is left alone.
    expect(toGsmSafePunctuation("Caller: José Muñoz")).toBe("Caller: José Muñoz");
    expect(boundSmsBody("a — b")).toBe("a - b");
  });

  it("classifies 429/5xx as retryable and other 4xx as permanent", async () => {
    const rateLimited = await createTwilioSmsProvider(TWILIO_ENV, mockFetch(429, "slow down")).send({
      to: "+1",
      body: "b",
      idempotencyKey: "k",
      signal,
    });
    expect(rateLimited).toMatchObject({ ok: false, retryable: true });

    const serverError = await createTwilioSmsProvider(TWILIO_ENV, mockFetch(503, "oops")).send({
      to: "+1",
      body: "b",
      idempotencyKey: "k",
      signal,
    });
    expect(serverError).toMatchObject({ ok: false, retryable: true });

    const badRequest = await createTwilioSmsProvider(TWILIO_ENV, mockFetch(400, "invalid To")).send({
      to: "junk",
      body: "b",
      idempotencyKey: "k",
      signal,
    });
    expect(badRequest).toMatchObject({ ok: false, retryable: false });
  });

  // Review pass 19 (#6): a 404 (wrong Account SID/path) or any other
  // non-400 4xx is a channel problem — deferred, never a row failure.
  it("classifies 404/405/422 as channel-level deferrals (authFailure), not permanent row failures", async () => {
    for (const status of [404, 405, 410, 422]) {
      const result = await createTwilioSmsProvider(TWILIO_ENV, mockFetch(status, `{"code":20404,"message":"not found"}`)).send({
        to: "+15555550100",
        body: "b",
        idempotencyKey: "k",
        signal,
      });
      expect(result).toMatchObject({ ok: false, retryable: true, authFailure: true });
    }
  });

  it("returns (not throws) a retryable failure on a network error/abort", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("aborted");
    }) as unknown as typeof fetch;
    const result = await createTwilioSmsProvider(TWILIO_ENV, fetchImpl).send({
      to: "+1",
      body: "b",
      idempotencyKey: "k",
      signal,
    });
    expect(result).toMatchObject({ ok: false, retryable: true });
  });

  it("throws at creation when a credential is missing (fail loud, never silently unprovidered)", () => {
    expect(() => createTwilioSmsProvider({ ...TWILIO_ENV, TWILIO_API_KEY_SECRET: "" } as NodeJS.ProcessEnv)).toThrow(
      /TWILIO_API_KEY_SECRET/
    );
  });
});

describe("createSendGridEmailProvider", () => {
  it("posts mail/send with Bearer auth, verified From, and the idempotency key in custom_args", async () => {
    const fetchImpl = mockFetch(202, "", { "x-message-id": "msg-1" });
    const provider = createSendGridEmailProvider(SENDGRID_ENV, fetchImpl);
    const result = await provider.send({
      to: "bo@example.com",
      subject: "New call",
      body: "hello",
      idempotencyKey: "n1:bo@example.com",
      signal,
    });

    expect(result).toEqual({ ok: true, providerMessageId: "msg-1" });
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.sendgrid.com/v3/mail/send");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer SG.key");
    const payload = JSON.parse(String(init.body)) as {
      personalizations: { to: { email: string }[]; custom_args: { idempotency_key_hash: string } }[];
      from: { email: string };
      subject: string;
    };
    expect(payload.personalizations[0].to[0].email).toBe("bo@example.com");
    // Hashed, never raw — the raw key embeds the recipient address.
    expect(payload.personalizations[0].custom_args.idempotency_key_hash).toBe(
      hashIdempotencyKey("n1:bo@example.com")
    );
    expect(JSON.stringify(payload.personalizations[0].custom_args)).not.toContain("bo@example.com");
    expect(payload.from.email).toBe("notify@checkmategroup.example.com");
    expect(init.signal).toBe(signal);
  });

  it("classifies 401 as a retryable channel-defer (authFailure) and 500 as retryable", async () => {
    const unauthorized = await createSendGridEmailProvider(SENDGRID_ENV, mockFetch(401, "bad key")).send({
      to: "a@b.c",
      subject: "s",
      body: "b",
      idempotencyKey: "k",
      signal,
    });
    expect(unauthorized).toMatchObject({ ok: false, retryable: true, authFailure: true });

    const serverError = await createSendGridEmailProvider(SENDGRID_ENV, mockFetch(500, "oops")).send({
      to: "a@b.c",
      subject: "s",
      body: "b",
      idempotencyKey: "k",
      signal,
    });
    expect(serverError).toMatchObject({ ok: false, retryable: true });
  });

  it("throws at creation when the From address is missing", () => {
    expect(() =>
      createSendGridEmailProvider({ ...SENDGRID_ENV, SENDGRID_FROM_EMAIL: " " } as NodeJS.ProcessEnv)
    ).toThrow(/SENDGRID_FROM_EMAIL/);
  });
});

describe("resolveConfiguredProviders", () => {
  it("returns nulls for none/none and real adapters when selected with credentials", () => {
    expect(resolveConfiguredProviders({} as NodeJS.ProcessEnv)).toEqual({ sms: null, email: null });

    const resolved = resolveConfiguredProviders({
      NOTIFICATION_SMS_PROVIDER: "twilio",
      NOTIFICATION_EMAIL_PROVIDER: "sendgrid",
      ...TWILIO_ENV,
      ...SENDGRID_ENV,
    } as NodeJS.ProcessEnv);
    expect(resolved.sms?.name).toBe("twilio");
    expect(resolved.email?.name).toBe("sendgrid");
  });

  it("rejects unknown provider names and selected providers with missing credentials", () => {
    expect(() => resolveConfiguredProviders({ NOTIFICATION_SMS_PROVIDER: "resend" } as NodeJS.ProcessEnv)).toThrow(
      /not a supported value/
    );
    expect(() =>
      resolveConfiguredProviders({ NOTIFICATION_SMS_PROVIDER: "twilio" } as NodeJS.ProcessEnv)
    ).toThrow(/TWILIO_ACCOUNT_SID/);
  });
});

describe("hardening details", () => {
  it("treats 408 as retryable", async () => {
    const result = await createTwilioSmsProvider(TWILIO_ENV, mockFetch(408, "timeout")).send({
      to: "+1",
      body: "b",
      idempotencyKey: "k",
      signal,
    });
    expect(result).toMatchObject({ ok: false, retryable: true });
  });

  it("still counts a 2xx as accepted when the response body fails to parse", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 201,
      text: async () => "",
      json: async () => {
        throw new Error("truncated body");
      },
      headers: { get: () => null },
    })) as unknown as typeof fetch;
    const result = await createTwilioSmsProvider(TWILIO_ENV, fetchImpl).send({
      to: "+1",
      body: "b",
      idempotencyKey: "k",
      signal,
    });
    // Accepted — only the message id is lost, never a duplicate retry.
    expect(result).toEqual({ ok: true, providerMessageId: null });
  });

  it("keeps the status classification when the FAILURE body cannot be decoded", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 400,
      text: async () => {
        throw new Error("unreadable");
      },
      headers: { get: () => null },
    })) as unknown as typeof fetch;
    const result = await createTwilioSmsProvider(TWILIO_ENV, fetchImpl).send({
      to: "junk",
      body: "b",
      idempotencyKey: "k",
      signal,
    });
    // 400 stays permanent — the unreadable body must not flip it retryable.
    expect(result).toMatchObject({ ok: false, retryable: false });
  });

  it("keeps the opt-out line as the LAST line when it must truncate (review pass 15)", () => {
    const body = `${"y".repeat(5000)}\nNext: call back.\n${SMS_OPT_OUT_LINE}`;
    const bounded = boundSmsBody(body);
    expect(bounded.length).toBeLessThanOrEqual(MAX_SMS_BODY_CHARS);
    expect(bounded).toContain("[truncated]");
    expect(bounded.split("\n").at(-1)).toBe(SMS_OPT_OUT_LINE);
    // A body without the line is cut from the tail exactly as before.
    expect(boundSmsBody("z".repeat(5000)).split("\n").at(-1)).not.toBe(SMS_OPT_OUT_LINE);
  });

  it("bounds an oversized SMS body under the provider limit with a truncation marker", async () => {
    const huge = "x".repeat(5000);
    expect(boundSmsBody(huge).length).toBeLessThanOrEqual(MAX_SMS_BODY_CHARS);
    expect(boundSmsBody(huge)).toContain("[truncated]");
    expect(boundSmsBody("short")).toBe("short");

    const fetchImpl = mockFetch(201, { sid: "SM1" });
    await createTwilioSmsProvider(TWILIO_ENV, fetchImpl).send({
      to: "+15555550100",
      body: huge,
      idempotencyKey: "k",
      signal,
    });
    const [, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    const sentBody = new URLSearchParams(String(init.body)).get("Body") ?? "";
    expect(sentBody.length).toBeLessThanOrEqual(MAX_SMS_BODY_CHARS);
  });
});

describe("retry scheduling inputs", () => {
  it("surfaces the provider's Retry-After (integer seconds) on a 429", async () => {
    const result = await createTwilioSmsProvider(TWILIO_ENV, mockFetch(429, "slow down", { "retry-after": "120" })).send(
      { to: "+1", body: "b", idempotencyKey: "k", signal }
    );
    expect(result).toMatchObject({ ok: false, retryable: true, retryAfterSeconds: 120 });
  });

  it("rejects a malformed From number at creation and defers the channel on Twilio sender-config error codes", async () => {
    expect(() =>
      createTwilioSmsProvider({ ...TWILIO_ENV, TWILIO_PHONE_NUMBER: "555-1234" } as NodeJS.ProcessEnv)
    ).toThrow(/E\.164/);

    // A well-formed but wrong/non-SMS-capable From surfaces as Twilio
    // error 21606 (HTTP 400) — channel defer, never per-row permanent.
    const result = await createTwilioSmsProvider(
      TWILIO_ENV,
      mockFetch(400, { code: 21606, message: "not a valid SMS-capable phone number" })
    ).send({ to: "+15555550100", body: "b", idempotencyKey: "k", signal });
    expect(result).toMatchObject({ ok: false, retryable: true, authFailure: true });
  });
});

describe("destination-specific vs channel-level Twilio errors, and Retry-After forms", () => {
  it("treats 21408 (destination region disabled) as a permanent PER-ROW failure, never a channel failure", async () => {
    const result = await createTwilioSmsProvider(
      TWILIO_ENV,
      mockFetch(400, { code: 21408, message: "Permission to send an SMS has not been enabled for the region" })
    ).send({ to: "+449999999999", body: "b", idempotencyKey: "k", signal });
    // One undeliverable international destination must not block every
    // later SMS lead notification.
    expect(result).toMatchObject({ ok: false, retryable: false });
    expect((result as { authFailure?: boolean }).authFailure).toBeUndefined();
  });

  it("preserves a long integer Retry-After and parses the HTTP-date form", async () => {
    const long = await createTwilioSmsProvider(TWILIO_ENV, mockFetch(429, "later", { "retry-after": "86400" })).send({
      to: "+1",
      body: "b",
      idempotencyKey: "k",
      signal,
    });
    expect(long).toMatchObject({ ok: false, retryable: true, retryAfterSeconds: 86400 });

    // HTTP-date form: passed through as the ABSOLUTE timestamp, never
    // converted to a relative delay with the worker's clock.
    const futureDate = new Date(Date.now() + 300_000);
    const dated = await createTwilioSmsProvider(
      TWILIO_ENV,
      mockFetch(429, "later", { "retry-after": futureDate.toUTCString() })
    ).send({ to: "+1", body: "b", idempotencyKey: "k", signal });
    const retryAtIso = (dated as { retryAtIso?: string }).retryAtIso;
    // toUTCString truncates milliseconds — compare at second precision.
    expect(retryAtIso).toBe(new Date(Math.floor(futureDate.getTime() / 1000) * 1000).toISOString());
  });
});
