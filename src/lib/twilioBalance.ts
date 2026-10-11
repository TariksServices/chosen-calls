/**
 * Twilio prepaid-balance check (2026-10-11).
 *
 * Twilio is prepaid: at a zero balance it suspends the WHOLE account, and
 * every number stops taking calls and texts — the real client's AI line,
 * both Google Voice front-door numbers, and the lead-text sender. That
 * happened around 2026-10-10 and nothing we monitor noticed: /health and
 * every check of our own were green, because our server was fine.
 *
 * Folded into the daily drift-check cron (scripts/check-agent-drift.ts),
 * so the operator is texted while there is still time to top up. A
 * SUSPENDED account is reported too — but it cannot be texted about
 * (texts go through Twilio), so the cron's nonzero exit, which makes
 * Render email the operator, is the signal that still gets through.
 *
 * Read-only: one GET of the account's Balance resource with the same
 * API key the SMS sender uses.
 */

export const TWILIO_BALANCE_ALERT_BELOW_USD = 10;

export type TwilioBalanceResult = { problems: string[]; balance: number | null } | { error: string };

export async function checkTwilioBalance(params: {
  accountSid: string | null;
  apiKeySid: string | null;
  apiKeySecret: string | null;
  fetchImpl?: typeof fetch;
  alertBelowUsd?: number;
}): Promise<TwilioBalanceResult> {
  const { accountSid, apiKeySid, apiKeySecret, fetchImpl = fetch } = params;
  const alertBelow = params.alertBelowUsd ?? TWILIO_BALANCE_ALERT_BELOW_USD;
  if (!accountSid || !apiKeySid || !apiKeySecret) {
    return { error: "Twilio balance check cannot run: TWILIO_ACCOUNT_SID / TWILIO_API_KEY_SID / TWILIO_API_KEY_SECRET missing" };
  }

  let response: Response;
  try {
    response = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Balance.json`, {
      headers: { Authorization: `Basic ${Buffer.from(`${apiKeySid}:${apiKeySecret}`).toString("base64")}` },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    return { error: `Twilio balance check failed to connect: ${err instanceof Error ? err.message : String(err)}` };
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // handled below
  }
  const record = (body ?? {}) as { balance?: unknown; currency?: unknown; code?: unknown; message?: unknown };

  if (!response.ok) {
    const message = typeof record.message === "string" ? record.message : "";
    // Twilio answers a suspended account with 401, code 20003, "... is not active".
    if (response.status === 401 && /not active/i.test(message)) {
      return {
        problems: [
          "Twilio account is SUSPENDED (not active) — every number is down: client AI lines, front-door numbers and lead texts. Usually the prepaid balance hit $0: add funds in the Twilio Console (reactivates in ~5-10 min) and keep auto-recharge on",
        ],
        balance: null,
      };
    }
    return { error: `Twilio balance check failed: HTTP ${response.status}${message ? ` — ${message}` : ""}` };
  }

  const balance = typeof record.balance === "string" ? Number(record.balance) : typeof record.balance === "number" ? record.balance : NaN;
  if (!Number.isFinite(balance)) return { error: "Twilio balance check: response had no readable balance" };
  const currency = typeof record.currency === "string" ? record.currency : "USD";

  if (balance < alertBelow) {
    return {
      problems: [
        `Twilio balance is ${currency === "USD" ? "$" : `${currency} `}${balance.toFixed(2)} (below $${alertBelow}) — at $0 Twilio suspends the account and every client line goes dead. Add funds in the Twilio Console and check that auto-recharge is on`,
      ],
      balance,
    };
  }
  return { problems: [], balance };
}
