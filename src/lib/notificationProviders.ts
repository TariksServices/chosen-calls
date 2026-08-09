/**
 * SMS/email delivery-provider interface — deliberately STUBBED, no real
 * provider integration exists yet.
 *
 * Why stubbed (verified against the repo, 2026-08-08, before this module
 * was written):
 *   - SMS provider: NOT decided. ARCHITECTURE.md §7 ("SMS/email provider
 *     — don't assume equivalence"): "Unchanged, still not decided."
 *     Twilio appears throughout the architecture as the TELEPHONY carrier
 *     under ElevenLabs' native integration (where ElevenLabs holds the
 *     Twilio credentials, not this backend) — that is a separate concern
 *     from SMS sending, and .env.example's Twilio block explicitly says
 *     "NOT a confirmed decision yet."
 *   - Email provider: no decision, no setup, no credential anywhere in
 *     the repo (no Resend/SendGrid/SMTP reference exists in any file or
 *     env var).
 *   - No credentials for either exist in the environment.
 * Per CLAUDE.md's rule on build-vs-buy decisions, picking one silently
 * here would be wrong; the interface below is what a real integration
 * plugs into once the decision is made (per §7, that decision needs its
 * own check of webhook auth, delivery-status reporting, and provider-side
 * idempotency-key support).
 *
 * The contract every real provider adapter must satisfy — all three are
 * MANDATORY, and a provider that cannot meet them is not eligible for
 * integration (this is part of the §7 provider-decision checklist, not a
 * nice-to-have):
 *   - Idempotent sends: send() takes an idempotencyKey (recipient-scoped,
 *     stable across retries — see notificationSender.ts's
 *     providerIdempotencyKey) and the adapter MUST wire it to the
 *     provider's server-side dedupe mechanism, so a retried send can
 *     never deliver twice. A provider with no dedupe support cannot be
 *     selected: the timeout path below abandons requests whose fate is
 *     unknown, and dedupe is the only thing that makes the subsequent
 *     retry safe against a late success.
 *   - Cancellation: send() receives an AbortSignal and the adapter MUST
 *     abort the actual underlying network request when it fires (fetch
 *     and every mainstream provider SDK accept a signal). The sender
 *     aborts on timeout BEFORE releasing the row for retry — a request
 *     that kept running after its claim was released is exactly the
 *     double-delivery the claim exists to prevent.
 *   - Failures are returned, never thrown: { ok: false, retryable }
 *     distinguishes "try again later" (network, 5xx, rate limit, abort)
 *     from "will never succeed" (invalid recipient, rejected content).
 *
 * resolveConfiguredProviders() reads NOTIFICATION_SMS_PROVIDER /
 * NOTIFICATION_EMAIL_PROVIDER ("none" default). With "none", the sender
 * worker REFUSES to run — leaving rows pending — rather than either lying
 * (a stub that "succeeds" would mark real notifications sent when nothing
 * was sent) or destroying them (a stub that "fails" would permanently
 * fail rows that a future real provider could have sent).
 */

export type ProviderSendResult =
  | { ok: true; providerMessageId: string | null }
  | { ok: false; error: string; retryable: boolean };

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
};

export type EmailProvider = {
  name: string;
  send: (args: EmailSendArgs) => Promise<ProviderSendResult>;
};

export type ConfiguredProviders = {
  sms: SmsProvider | null;
  email: EmailProvider | null;
};

// The only recognized values today. Adding a real provider means: decide
// it (CLAUDE.md rule 6 — tradeoffs first), add its name here, implement
// its adapter against the interface above, and document its credentials
// in .env.example.
const KNOWN_PROVIDER_VALUES = ["none"] as const;

export function resolveConfiguredProviders(env: NodeJS.ProcessEnv = process.env): ConfiguredProviders {
  const smsSetting = (env.NOTIFICATION_SMS_PROVIDER ?? "none").trim().toLowerCase();
  const emailSetting = (env.NOTIFICATION_EMAIL_PROVIDER ?? "none").trim().toLowerCase();

  for (const [name, value] of [
    ["NOTIFICATION_SMS_PROVIDER", smsSetting],
    ["NOTIFICATION_EMAIL_PROVIDER", emailSetting],
  ] as const) {
    if (!(KNOWN_PROVIDER_VALUES as readonly string[]).includes(value)) {
      // Fail loud on an unknown provider name rather than silently
      // treating it as "none" — a typo'd real provider name must not
      // quietly disable delivery.
      throw new Error(
        `${name}="${value}" is not a supported value (supported: ${KNOWN_PROVIDER_VALUES.join(", ")}). ` +
          "No real SMS/email provider integration exists yet — see src/lib/notificationProviders.ts."
      );
    }
  }

  return { sms: null, email: null };
}
