/**
 * Twilio Verify — SMS code verification for the public consent form.
 *
 * Why Verify and not our own number: Verify sends OTPs through Twilio's
 * own pre-registered sending infrastructure, which is exempt from the
 * A2P 10DLC campaign requirement (Twilio docs, confirmed 2026-08-24) —
 * so consent verification works before our campaign is approved, and
 * Verify's built-in protections (Fraud Guard, per-verification attempt
 * limits, 10-minute code expiry) come with it.
 *
 * Credentials: the same Standard API key the SMS provider uses
 * (TWILIO_API_KEY_SID/TWILIO_API_KEY_SECRET) plus TWILIO_VERIFY_SERVICE_SID
 * (a service identifier, not a secret). Read at call time, same posture
 * as notificationProviders.ts — missing configuration fails the request,
 * never the process.
 */

export type VerifyStartResult = { ok: true } | { ok: false; reason: string };
export type VerifyCheckResult = { ok: true; approved: boolean } | { ok: false; reason: string };

type FetchLike = (url: string, init?: RequestInit) => Promise<{ status: number; text(): Promise<string> }>;

function verifyCredentials(env: NodeJS.ProcessEnv):
  | { ok: true; basicAuth: string; serviceSid: string }
  | { ok: false; reason: string } {
  const apiKeySid = env.TWILIO_API_KEY_SID ?? "";
  const apiKeySecret = env.TWILIO_API_KEY_SECRET ?? "";
  const serviceSid = env.TWILIO_VERIFY_SERVICE_SID ?? "";
  if (apiKeySid === "" || apiKeySecret === "" || serviceSid === "") {
    return {
      ok: false,
      reason:
        "TWILIO_API_KEY_SID, TWILIO_API_KEY_SECRET, and TWILIO_VERIFY_SERVICE_SID are all required for SMS verification. See .env.example.",
    };
  }
  return {
    ok: true,
    basicAuth: Buffer.from(`${apiKeySid}:${apiKeySecret}`).toString("base64"),
    serviceSid,
  };
}

async function verifyApiPost(
  path: "Verifications" | "VerificationCheck",
  form: Record<string, string>,
  env: NodeJS.ProcessEnv,
  fetchImpl: FetchLike
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; reason: string }> {
  const creds = verifyCredentials(env);
  if (!creds.ok) {
    return { ok: false, reason: creds.reason };
  }
  const url = `https://verify.twilio.com/v2/Services/${creds.serviceSid}/${path}`;
  let status: number;
  let text: string;
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Basic ${creds.basicAuth}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(form).toString(),
      // Bounded like every other external call in this codebase (the
      // sender's and reconciliation's discipline): a hung Twilio
      // connection must fail the submission into the honest "pending"
      // path, not stall the /signup request indefinitely.
      signal: AbortSignal.timeout(30_000),
    });
    status = response.status;
    text = await response.text();
  } catch (err) {
    return { ok: false, reason: `Twilio Verify request failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { ok: false, reason: `Twilio Verify returned non-JSON (HTTP ${status})` };
  }
  if (status < 200 || status >= 300) {
    // Twilio error payloads carry code/message; message is safe to log
    // (no caller data beyond what we sent).
    const message = typeof body.message === "string" ? body.message : `HTTP ${status}`;
    return { ok: false, reason: `Twilio Verify: ${message}` };
  }
  return { ok: true, body };
}

// Sends a 6-digit code by SMS to `phoneE164`. One outstanding
// verification per number per service; re-sending re-uses/refreshes it.
export async function startSmsVerification(
  phoneE164: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: FetchLike = fetch
): Promise<VerifyStartResult> {
  const result = await verifyApiPost("Verifications", { To: phoneE164, Channel: "sms" }, env, fetchImpl);
  return result.ok ? { ok: true } : result;
}

// Checks a submitted code. `approved: false` means a wrong/expired code —
// an expected user outcome, distinct from transport/config failure.
export async function checkSmsVerification(
  phoneE164: string,
  code: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: FetchLike = fetch
): Promise<VerifyCheckResult> {
  const result = await verifyApiPost("VerificationCheck", { To: phoneE164, Code: code }, env, fetchImpl);
  if (!result.ok) {
    // Twilio returns 404 when the verification expired or was never
    // started — for the submitter that is indistinguishable from a wrong
    // code, so map it to approved:false rather than an operational error.
    if (result.reason.includes("was not found")) {
      return { ok: true, approved: false };
    }
    return result;
  }
  return { ok: true, approved: result.body.status === "approved" };
}
