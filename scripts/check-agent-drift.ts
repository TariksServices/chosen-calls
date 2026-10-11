/**
 * CLI wrapper for the daily agent drift-check alert. All real logic (and
 * its tests) live in src/lib/agentDriftAlert.ts; this file loads the
 * environment, wires the shared live-agent check, the Supabase-backed
 * dedupe store, and the Twilio SMS provider, and runs one pass.
 *
 * Exit code: nonzero on ANY non-ok verdict (mismatch or check error) so
 * the Render cron run itself shows as failed in the dashboard — a second
 * signal alongside the operator text, and the only one if the SMS
 * channel is misconfigured. An "ok" verdict exits 0.
 *
 * Deliberately does NOT import config.ts: this worker touches no caller
 * data and texts only the operator, and it must keep running exactly
 * when the readiness/consistency gates are failing (that is the moment
 * it exists for). It does need ELEVENLABS_API_KEY (the standing
 * read-scoped key /health already uses), the Supabase service
 * credentials, NOTIFICATION_SMS_PROVIDER=twilio with its credentials,
 * and OPERATOR_ALERT_PHONE — the same env group as every other worker.
 *
 * Also checks the Twilio prepaid balance (src/lib/twilioBalance.ts):
 * texts below $10; a suspended account cannot be texted about, so the
 * nonzero exit (Render's failed-run email) is the signal there.
 *
 * Usage: npm run drift:check   (Render cron: daily 12:30 UTC, render.yaml)
 */

import "dotenv/config";
import { supabase } from "../src/lib/supabase";
import { checkLiveAgentConsistency } from "../src/lib/liveAgentConsistency";
import { resolveConfiguredProviders } from "../src/lib/notificationProviders";
import { isValidE164PhoneNumber } from "../src/config/fixedAllowlists";
import {
  checkApprovedConfigSignatures,
  checkClientRoleExposure,
  createSupabaseDriftAlertStore,
  mergeSignatureCensus,
  runDriftCheckPass,
} from "../src/lib/agentDriftAlert";
import { getApprovedConfigHmacKey } from "../src/lib/approvedConfigSignature";
import { checkNotificationBacklog } from "../src/lib/notificationBacklog";
import { checkTwilioBalance } from "../src/lib/twilioBalance";

const log = {
  info: (obj: Record<string, unknown>, msg: string) => console.log(msg, JSON.stringify(obj)),
  warn: (obj: Record<string, unknown>, msg: string) => console.warn(msg, JSON.stringify(obj)),
  error: (obj: Record<string, unknown>, msg: string) => console.error(msg, JSON.stringify(obj)),
};

async function main(): Promise<void> {
  const apiKey = process.env.ELEVENLABS_API_KEY?.trim() ?? "";
  // A blank key is still RUN through the check (it yields the
  // notConfigured error verdict) so the operator gets texted about it —
  // refusing to run here would recreate the silent failure.
  if (apiKey === "") {
    log.error({}, "ELEVENLABS_API_KEY is not set — the drift check will report an unverifiable state and alert");
  }

  // SMS channel: resolved the same way the notifications cron does. A
  // misconfiguration must not stop the check — it degrades to logs +
  // the nonzero exit, and says so loudly.
  let sms = null as ReturnType<typeof resolveConfiguredProviders>["sms"];
  try {
    sms = resolveConfiguredProviders().sms;
  } catch (err) {
    log.error({ err: err instanceof Error ? err.message : String(err) }, "SMS provider could not be resolved — drift alerts cannot be texted this run");
  }
  const rawPhone = process.env.OPERATOR_ALERT_PHONE?.trim() ?? "";
  const operatorPhone = isValidE164PhoneNumber(rawPhone) ? rawPhone : null;
  if (operatorPhone === null) {
    log.error(
      { operatorPhoneSet: rawPhone !== "" },
      "OPERATOR_ALERT_PHONE is blank or not E.164 — drift alerts cannot be texted this run"
    );
  }

  // Names for the text body; a failure here only costs readability.
  const businessNames = new Map<string, string>();
  const { data: rows, error: namesError } = await supabase.from("businesses").select("business_id, name");
  if (namesError) {
    log.warn({ err: namesError.message }, "business names unavailable — the alert will show business ids");
  } else {
    for (const row of rows ?? []) businessNames.set(row.business_id, row.name);
  }

  // Review pass 16 (#3): a missing operator channel is a FAILED run, not
  // a quiet one — the 2026-09-05..11 gap (OPERATOR_ALERT_PHONE absent on
  // Render) hid behind exit 0 on every healthy day.
  const operatorChannelMissing = sms === null || operatorPhone === null;
  if (operatorChannelMissing) {
    log.error({ smsConfigured: sms !== null, operatorPhoneValid: operatorPhone !== null }, "OPERATOR ALERT CHANNEL UNAVAILABLE — this run is marked failed so Render shows it, even if there is no drift");
    process.exitCode = 1;
  }

  // Review pass 16 (#4): the approved-config signature census rides
  // along. An unsigned/tampered business is a proven, alertable problem.
  let hmacKey: string | null = null;
  let keyError: string | null = null;
  try {
    hmacKey = getApprovedConfigHmacKey();
  } catch (err) {
    keyError = err instanceof Error ? err.message : String(err);
  }

  const result = await runDriftCheckPass({
    check: async () => {
      const live = await checkLiveAgentConsistency({ supabase, apiKey: apiKey === "" ? null : apiKey });
      const census = hmacKey === null ? { error: `APPROVED_CONFIG_HMAC_KEY unusable: ${keyError}` } : await checkApprovedConfigSignatures(supabase, hmacKey);
      // Review pass 17 (#8): database exposure census rides along too.
      const exposure = await checkClientRoleExposure(supabase);
      // Review pass 19 (#5): a stuck notification queue is a proven,
      // alertable problem — the daily text says so.
      const backlogResult = await checkNotificationBacklog(supabase);
      const backlog = "error" in backlogResult ? backlogResult : { problems: backlogResult.problems };
      // Twilio prepaid balance (2026-10-11): a $0 balance suspended the
      // whole account and took the client's line down unnoticed.
      const twilioBalance = await checkTwilioBalance({
        accountSid: process.env.TWILIO_ACCOUNT_SID?.trim() || null,
        apiKeySid: process.env.TWILIO_API_KEY_SID?.trim() || null,
        apiKeySecret: process.env.TWILIO_API_KEY_SECRET?.trim() || null,
      });
      if (!("error" in twilioBalance) && twilioBalance.balance !== null) {
        log.info({ balanceUsd: twilioBalance.balance }, "twilio balance read");
      }
      const balance = "error" in twilioBalance ? twilioBalance : { problems: twilioBalance.problems };
      return mergeSignatureCensus(
        mergeSignatureCensus(mergeSignatureCensus(mergeSignatureCensus(live, census), exposure), backlog),
        balance
      );
    },
    store: createSupabaseDriftAlertStore(supabase),
    sms,
    operatorPhone,
    businessNames,
    log,
  });
  log.info({ ...result }, "agent drift check pass complete");
  if (result.verdict !== "ok") process.exitCode = 1;
}

main().catch((err) => {
  log.error({ err: err instanceof Error ? err.message : String(err) }, "agent drift check crashed");
  process.exitCode = 1;
});
