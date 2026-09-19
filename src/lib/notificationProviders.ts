/**
 * SMS/email delivery providers. DECIDED (2026-08-08, user-confirmed):
 * Twilio for SMS, Twilio SendGrid for email — one account, two products.
 *
 * Idempotency reality, verified against CURRENT official docs at
 * implementation time (2026-08-08), not assumed from training data:
 *   - Twilio's Messages API documents NO idempotency key on message
 *     creation (the idempotency tokens in Twilio's docs belong to the
 *     Alarms API and to Twilio's own outbound webhooks — not to sends).
 *   - SendGrid's v3 mail/send documents NO idempotency key either.
 * The original contract required provider-side dedupe as an eligibility
 * criterion; with the decided products offering none, that guarantee is
 * REPLACED at our layer, explicitly and with its residual named:
 *   - The claim lease + database-time pre-send renewal + fenced/verified
 *     transitions (notificationSender.ts) already prevent every
 *     concurrent double-send path.
 *   - The one case provider dedupe would have covered that our layer
 *     structurally cannot: a crash/abort AFTER the provider accepted the
 *     request but BEFORE the sent transition was recorded — the retry
 *     then delivers a duplicate. Accepted deliberately as at-least-once
 *     delivery: for this product a rare duplicate SMS/email to the
 *     business is strictly better than a silently lost lead
 *     notification. The idempotencyKey is still sent where a harmless
 *     slot exists (SendGrid custom_args) for traceability.
 *
 * The rest of the contract stands, MANDATORY:
 *   - Cancellation: send() receives an AbortSignal and MUST abort the
 *     actual underlying network request when it fires (both adapters
 *     pass it straight to fetch). The sender aborts on timeout BEFORE
 *     releasing the row for retry.
 *   - Failures are returned, never thrown: { ok: false, retryable }
 *     distinguishes "try again later" (network error, 429, 5xx, abort)
 *     from "will never succeed" (invalid recipient, rejected content —
 *     other 4xx).
 *
 * resolveConfiguredProviders() reads NOTIFICATION_SMS_PROVIDER
 * ("none" | "twilio") / NOTIFICATION_EMAIL_PROVIDER ("none" |
 * "sendgrid"). A selected provider with missing credentials throws at
 * resolution (fail loud, never silently unprovidered); with "none" the
 * sender worker refuses to drain that channel, leaving rows pending.
 */

export type ProviderSendResult =
  | { ok: true; providerMessageId: string | null }
  // authFailure (401/403): credentials rejected — the sender defers the
  // whole channel (releases without counting an attempt) instead of
  // burning retry budget or permanently failing real leads over a
  // fixable configuration problem.
  // retryAfterSeconds: Retry-After integer form (a relative duration).
  // retryAtIso: Retry-After HTTP-date form, passed through as the
  // ABSOLUTE timestamp — never converted to a relative delay with the
  // worker's clock; the database compares it against its own now()
  // (same time-authority discipline as claim renewal).
  | {
      ok: false;
      error: string;
      retryable: boolean;
      authFailure?: boolean;
      retryAfterSeconds?: number;
      retryAtIso?: string;
    };

export type SmsSendArgs = {
  to: string;
  body: string;
  idempotencyKey: string;
  // MUST be honored — abort the underlying network request when it
  // fires. See the contract in this file's header.
  signal: AbortSignal;
};

export type EmailSendArgs = {
  to: string;
  subject: string;
  body: string;
  idempotencyKey: string;
  signal: AbortSignal;
};

export type SmsProvider = {
  name: string;
  send: (args: SmsSendArgs) => Promise<ProviderSendResult>;
  // Poll the provider for a message's current status (review pass 17,
  // #5): the receipt sweep uses it for texts still unconfirmed 15+
  // minutes after acceptance — a receipt that beat our own SID write, or
  // one lost to a restart. null = unknown/unsupported.
  fetchMessageStatus?: (providerMessageId: string) => Promise<{ status: string; errorCode: string | null } | null>;
};

export type EmailProvider = {
  name: string;
  send: (args: EmailSendArgs) => Promise<ProviderSendResult>;
};

export type ConfiguredProviders = {
  sms: SmsProvider | null;
  email: EmailProvider | null;
};

import { createHash } from "node:crypto";
import { isValidE164PhoneNumber, isValidEmailAddress, redactLast2 } from "../config/fixedAllowlists";

export function hashIdempotencyKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

function requiredCredential(env: NodeJS.ProcessEnv, name: string, providerLabel: string): string {
  const value = env[name]?.trim() ?? "";
  if (value === "") {
    throw new Error(
      `${name} is required when ${providerLabel} is the configured provider and was not set. See .env.example.`
    );
  }
  return value;
}

// Classification comes from the STATUS alone — the body is diagnostic
// text only, read defensively (a failure to decode it must never change
// or lose the classification the status already established).
async function classifyHttpFailure(
  status: number,
  response: { text: () => Promise<string>; headers?: { get: (name: string) => string | null } }
): Promise<ProviderSendResult> {
  let bodyText: string;
  try {
    bodyText = await response.text();
  } catch {
    bodyText = "(response body unreadable)";
  }
  // Honor the provider's own Retry-After when present — the sender uses
  // it as the retry delay instead of its own exponential backoff. Both
  // valid RFC forms are parsed: integer seconds, and an HTTP-date
  // (converted to seconds from now, floored at 0).
  const retryAfterRaw = response.headers?.get("retry-after")?.trim() ?? null;
  let retryAfterSeconds: number | undefined;
  let retryAtIso: string | undefined;
  if (retryAfterRaw !== null && retryAfterRaw !== "") {
    if (/^\d+$/.test(retryAfterRaw)) {
      retryAfterSeconds = Number(retryAfterRaw);
    } else {
      const parsedDate = Date.parse(retryAfterRaw);
      if (!Number.isNaN(parsedDate)) {
        retryAtIso = new Date(parsedDate).toISOString();
      }
    }
  }
  // Channel-level (deferred, no attempt spent — see ProviderSendResult's
  // authFailure): 401/403 credentials rejected, and — review pass 19
  // (2026-09-19, #6) — EVERY other 4xx except 400/408/429. A 404 is a
  // wrong Account SID or path, 405/410/415/422 a wrong endpoint or
  // encoding: none of those is this row's fault, and treating them as
  // permanent used to mark every pending lead `failed` ten per run over
  // one mistyped env value. Only 400 means "this request/recipient/
  // content is wrong" and fails the row (the sender-config codes inside
  // 400 are re-classified by the Twilio adapter). 408, 429 and 5xx are
  // transient retries.
  const authFailure = status >= 401 && status <= 499 && status !== 408 && status !== 429 && status !== 400;
  return {
    ok: false,
    error: `HTTP ${status}: ${bodyText.slice(0, 300)}`,
    retryable: authFailure || status === 408 || status === 429 || status >= 500,
    ...(authFailure ? { authFailure: true } : {}),
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    ...(retryAtIso !== undefined ? { retryAtIso } : {}),
  };
}

// Twilio error codes that mean the configured SENDER (From number) is
// wrong — not this row's recipient/content. They arrive as HTTP 400,
// which would otherwise be a permanent per-row failure; a
// configuration-level sender error must defer the channel instead of
// destroying queued rows one by one. 21212: invalid From; 21606: From
// not owned by this account / not SMS-capable. Deliberately NOT 21408
// (permission not enabled for the DESTINATION region) — that is
// specific to the row's recipient, and treating it as a channel failure
// would let one undeliverable international destination block every
// later SMS forever; it stays a permanent per-row failure.
const TWILIO_SENDER_CONFIG_ERROR_CODES = new Set([21212, 21606]);

export function extractTwilioErrorCode(errorText: string): number | null {
  const match = /"code":\s*(\d+)/.exec(errorText);
  return match !== null ? Number(match[1]) : null;
}

// Twilio's documented hard maximum message size is 1600 characters;
// anything longer is rejected outright. Bounded here, at the last
// moment before the wire, so an unusually long AI-derived free-text
// reason can never turn a real notification into a permanent 400 — the
// frozen full body stays intact in the outbox row and in the email copy.
export const MAX_SMS_BODY_CHARS = 1500;

// Carrier requirement (A2P 10DLC): every outbound SMS carries opt-out
// language. Lives here, next to the truncation, because truncation is
// the one place it could be lost — the composers put it LAST, and a
// tail cut used to remove it first (review pass 15).
export const SMS_OPT_OUT_LINE = "Reply STOP to opt out.";

// Punctuation we write ourselves that is NOT in the GSM-7 alphabet
// (em/en dashes, ellipsis, curly quotes, the warning emoji). One such
// character switches the whole message to UCS-2 encoding — 70-character
// segments instead of 160 — so a 480-character text becomes 8 segments
// instead of 4 (2026-09-11: an 8-segment lead text was refused by the
// recipient's carrier as spam, error 30007). Only OUR punctuation is
// mapped; a caller's name with an accented letter is left alone.
const GSM_PUNCTUATION: [RegExp, string][] = [
  [/[\u2014\u2013\u2012\u2015]/g, "-"],
  [/\u2026/g, "..."],
  [/[\u2018\u2019\u201A]/g, "'"],
  [/[\u201C\u201D\u201E]/g, '"'],
  [/\u26A0\uFE0F?\s*/g, "WARNING: "],
  [/\u00A0/g, " "],
];
export function toGsmSafePunctuation(text: string): string {
  let out = text;
  for (const [pattern, replacement] of GSM_PUNCTUATION) out = out.replace(pattern, replacement);
  return out;
}

export function boundSmsBody(rawBody: string): string {
  const body = toGsmSafePunctuation(rawBody);
  if (body.length <= MAX_SMS_BODY_CHARS) return body;
  const marker = "... [truncated]";
  const optOutTail = `\n${SMS_OPT_OUT_LINE}`;
  if (body.endsWith(optOutTail)) {
    // Cut the middle, keep the compliance line as the final line.
    const head = body.slice(0, body.length - optOutTail.length);
    return `${head.slice(0, MAX_SMS_BODY_CHARS - marker.length - optOutTail.length)}${marker}${optOutTail}`;
  }
  return `${body.slice(0, MAX_SMS_BODY_CHARS - marker.length)}${marker}`;
}

// Where Twilio should POST delivery receipts (delivered / undelivered /
// failed) for every SMS we send: PUBLIC_BASE_URL + the receiver route in
// src/routes/twilioSmsStatus.ts. Without PUBLIC_BASE_URL no callback is
// requested and "sent" keeps meaning only "the provider accepted it" —
// the silent-failure gap this closes (2026-09-11: a lead text was
// carrier-rejected and nothing noticed). The value must be the exact
// public origin, https, no path, no trailing slash — Twilio signs the
// callback with precisely this URL and the receiver rebuilds it from the
// request to verify.
export const SMS_STATUS_CALLBACK_PATH = "/webhooks/twilio-sms-status";
export function smsStatusCallbackUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = (env.PUBLIC_BASE_URL ?? "").trim();
  if (raw === "") return null;
  if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(raw)) {
    throw new Error(
      `PUBLIC_BASE_URL must be the bare https origin of this service (e.g. https://checkmate-ai-receptionist.onrender.com — no path, no trailing slash); refusing to request SMS delivery receipts at a URL Twilio would sign differently.`
    );
  }
  return `${raw}${SMS_STATUS_CALLBACK_PATH}`;
}

// fetchImpl injectable for tests; both adapters pass the AbortSignal
// straight to fetch, so an abort tears down the real request.
export function createTwilioSmsProvider(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): SmsProvider {
  const accountSid = requiredCredential(env, "TWILIO_ACCOUNT_SID", "Twilio SMS");
  // API key (SID + Secret), NOT the account Auth Token (2026-08-18,
  // user-decided): a Standard API key authenticates the same Messages
  // endpoint via Basic auth while being individually revocable and not
  // granting full account control the way the Auth Token does. The
  // Account SID stays — it addresses the account in the URL; only the
  // AUTHENTICATING credential changed. The Auth Token is read by exactly
  // ONE place — src/routes/twilioFrontdoor.ts (TWILIO_AUTH_TOKEN,
  // 2026-09-08), because Twilio signs its webhooks with the Auth Token
  // and nothing else — never by any API call in this codebase.
  const apiKeySid = requiredCredential(env, "TWILIO_API_KEY_SID", "Twilio SMS");
  const apiKeySecret = requiredCredential(env, "TWILIO_API_KEY_SECRET", "Twilio SMS");
  const fromNumber = requiredCredential(env, "TWILIO_PHONE_NUMBER", "Twilio SMS");
  // Shape validation at resolution (fail loud at startup, not per-row at
  // send time): a malformed From would make Twilio 400 every SMS row.
  // Ownership/SMS-capability of the number can only be verified against
  // Twilio's live API — not done here; a wrong-but-well-formed number
  // surfaces as the sender-config error codes below, which defer the
  // channel rather than failing rows.
  if (!isValidE164PhoneNumber(fromNumber)) {
    throw new Error(
      `TWILIO_PHONE_NUMBER is not a valid E.164 phone number (e.g. +15551234567; value ends in "${redactLast2(fromNumber)}") — refusing to start the SMS channel with a sender Twilio would reject.`
    );
  }
  const basicAuth = Buffer.from(`${apiKeySid}:${apiKeySecret}`).toString("base64");
  // Resolved once, at provider construction (fail loud at startup on a
  // malformed value, same as the From number above).
  const statusCallback = smsStatusCallbackUrl(env);

  return {
    name: "twilio",
    fetchMessageStatus: async (providerMessageId: string) => {
      if (!/^[SM]M[0-9a-f]{32}$/i.test(providerMessageId)) return null;
      try {
        const response = await fetchImpl(
          `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages/${providerMessageId}.json`,
          { headers: { Authorization: `Basic ${basicAuth}` }, signal: AbortSignal.timeout(15_000) }
        );
        if (!response.ok) return null;
        const body = (await response.json()) as { status?: unknown; error_code?: unknown };
        if (typeof body.status !== "string") return null;
        const errorCode = body.error_code === null || body.error_code === undefined ? null : String(body.error_code);
        return { status: body.status.toLowerCase(), errorCode };
      } catch {
        return null;
      }
    },
    send: async (args: SmsSendArgs): Promise<ProviderSendResult> => {
      try {
        const form = new URLSearchParams({ To: args.to, From: fromNumber, Body: boundSmsBody(args.body) });
        if (statusCallback !== null) form.set("StatusCallback", statusCallback);
        const response = await fetchImpl(
          `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`,
          {
            method: "POST",
            headers: {
              Authorization: `Basic ${basicAuth}`,
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: form.toString(),
            signal: args.signal,
          }
        );
        if (!response.ok) {
          const failure = await classifyHttpFailure(response.status, response);
          if (
            !failure.ok &&
            response.status === 400 &&
            TWILIO_SENDER_CONFIG_ERROR_CODES.has(extractTwilioErrorCode(failure.error) ?? -1)
          ) {
            // Sender/account configuration problem — defer the channel
            // (same handling as rejected credentials), never a permanent
            // per-row failure.
            return { ...failure, retryable: true, authFailure: true };
          }
          return failure;
        }
        // A 2xx means the provider ACCEPTED the message — a body that
        // fails to parse afterwards must never turn an accepted send
        // into a duplicate-producing retry; it only costs the message id.
        let sid: string | null = null;
        try {
          const body = (await response.json()) as { sid?: unknown };
          sid = typeof body.sid === "string" ? body.sid : null;
        } catch {
          sid = null;
        }
        return { ok: true, providerMessageId: sid };
      } catch (err) {
        // Network failure or abort — retryable by definition.
        return { ok: false, error: err instanceof Error ? err.message : String(err), retryable: true };
      }
    },
  };
}

export function createSendGridEmailProvider(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): EmailProvider {
  const apiKey = requiredCredential(env, "SENDGRID_API_KEY", "SendGrid email");
  const fromEmail = requiredCredential(env, "SENDGRID_FROM_EMAIL", "SendGrid email");
  if (!isValidEmailAddress(fromEmail)) {
    throw new Error(
      `SENDGRID_FROM_EMAIL is not a valid email address (value ends in "${redactLast2(fromEmail)}") — refusing to start the email channel with a sender SendGrid would reject.`
    );
  }

  return {
    name: "sendgrid",
    send: async (args: EmailSendArgs): Promise<ProviderSendResult> => {
      try {
        const response = await fetchImpl("https://api.sendgrid.com/v3/mail/send", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            personalizations: [
              {
                to: [{ email: args.to }],
                // No native dedupe exists (see header) — an OPAQUE hash
                // of the idempotency key is recorded for traceability so
                // a duplicate can be diagnosed. Hashed, never raw: the
                // raw key embeds the recipient address, and provider
                // metadata is long-retained — no caller PII belongs in
                // it beyond what the send itself requires.
                custom_args: { idempotency_key_hash: hashIdempotencyKey(args.idempotencyKey) },
              },
            ],
            from: { email: fromEmail },
            subject: args.subject,
            content: [{ type: "text/plain", value: args.body }],
          }),
          signal: args.signal,
        });
        if (!response.ok) {
          return classifyHttpFailure(response.status, response);
        }
        // mail/send returns 202 with an empty body; the send identifier
        // travels in the X-Message-Id header.
        return { ok: true, providerMessageId: response.headers.get("x-message-id") };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err), retryable: true };
      }
    },
  };
}

const KNOWN_SMS_VALUES = ["none", "twilio"] as const;
const KNOWN_EMAIL_VALUES = ["none", "sendgrid"] as const;

export function resolveConfiguredProviders(env: NodeJS.ProcessEnv = process.env): ConfiguredProviders {
  const smsSetting = (env.NOTIFICATION_SMS_PROVIDER ?? "none").trim().toLowerCase();
  const emailSetting = (env.NOTIFICATION_EMAIL_PROVIDER ?? "none").trim().toLowerCase();

  // Fail loud on an unknown provider name rather than silently treating
  // it as "none" — a typo'd provider name must not quietly disable
  // delivery.
  if (!(KNOWN_SMS_VALUES as readonly string[]).includes(smsSetting)) {
    throw new Error(
      `NOTIFICATION_SMS_PROVIDER="${smsSetting}" is not a supported value (supported: ${KNOWN_SMS_VALUES.join(", ")}).`
    );
  }
  if (!(KNOWN_EMAIL_VALUES as readonly string[]).includes(emailSetting)) {
    throw new Error(
      `NOTIFICATION_EMAIL_PROVIDER="${emailSetting}" is not a supported value (supported: ${KNOWN_EMAIL_VALUES.join(", ")}).`
    );
  }

  return {
    sms: smsSetting === "twilio" ? createTwilioSmsProvider(env) : null,
    email: emailSetting === "sendgrid" ? createSendGridEmailProvider(env) : null,
  };
}
