/**
 * Twilio inbound SMS webhook — STOP / START handling (review pass 19,
 * 2026-09-19, finding 14).
 *
 * Twilio's own opt-out handling blocks a number the moment it replies
 * STOP and refuses every later message to it with error 21610. Until
 * this route existed the platform never learned that: each later lead
 * text failed one at a time, the operator got one alert per lost lead,
 * and new rows kept queueing to a number that would refuse them.
 *
 * The From number (TWILIO_PHONE_NUMBER) has its incoming-message
 * webhook pointed here (PUBLIC_BASE_URL + /webhooks/twilio-sms-inbound).
 * On a message:
 *   - X-Twilio-Signature is verified exactly like the front door and
 *     the receipt route (TWILIO_AUTH_TOKEN). Forged posts: 403.
 *   - A STOP-family keyword (src/lib/smsOptOuts.ts) records the sender's
 *     number in sms_opt_outs, and — if it is a business's notification
 *     recipient — texts the operator ONCE naming the business, so a
 *     human switches that client to email/dashboard and calls them.
 *     If it is the OPERATOR's own number, the register still records it
 *     and the log says so at error level (no text can reach them).
 *   - A START-family keyword lifts the opt-out (revoked_at) and texts
 *     the operator that lead texts resume.
 *   - Anything else is ignored (a caller texting the business line by
 *     mistake is not our conversation to have).
 *   - The reply is an empty TwiML <Response/> — Twilio's built-in
 *     opt-out sends its own confirmation; we must not send another.
 *
 * Exempt from the live-agent drift gate like the other Twilio routes:
 * Twilio posts once, and a STOP that goes unrecorded is exactly the
 * silent failure this route ends. It reads no caller data.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import type { supabase as SupabaseClientInstance } from "../lib/supabase";
import type { verifyTwilioSignature as VerifyTwilioSignatureFn } from "../lib/twilioSignature";
import type { SmsProvider } from "../lib/notificationProviders";
import { classifyOptOutKeyword, recordSmsOptOut, revokeSmsOptOut } from "../lib/smsOptOuts";
import { deliverOperatorAlertNow, enqueueOperatorAlert } from "../lib/operatorAlerts";

export const TWILIO_SMS_INBOUND_PATH = "/webhooks/twilio-sms-inbound";

const E164 = /^\+[1-9]\d{6,14}$/;
const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';
const TWIML_CONTENT_TYPE = "text/xml; charset=utf-8";

export type TwilioSmsInboundDeps = {
  verifyTwilioSignature: typeof VerifyTwilioSignatureFn;
  twilioAuthToken: string;
  supabase: typeof SupabaseClientInstance;
  alertSms: SmsProvider | null;
  operatorPhone: string | null;
  now?: () => Date;
};

// Operator text: the client's business name (or the number's last two
// digits when no business claims it). No caller data. GSM-7 by hand.
export function composeOptOutOperatorAlert(inputs: { kind: "opt_out" | "opt_in"; businessNames: string[]; phoneLast2: string; at: Date }): string {
  const when = inputs.at.toISOString().replace("T", " ").slice(0, 16);
  const who = inputs.businessNames.length > 0 ? inputs.businessNames.join(" / ") : `a number ending in ${inputs.phoneLast2}`;
  if (inputs.kind === "opt_out") {
    return [
      `Chosen Calls ALERT (${when} UTC): ${who} replied STOP to lead texts.`,
      "Twilio now refuses every text to that number. Their lead notifications will be marked failed (with an alert each) until they text START.",
      "Call them now and switch them to email/dashboard, or have them reply START.",
      "Reply STOP to opt out.",
    ].join("\n");
  }
  return [
    `Chosen Calls (${when} UTC): ${who} replied START - lead texts to them resume.`,
    "Reply STOP to opt out.",
  ].join("\n");
}

export async function twilioSmsInboundRoutes(
  app: FastifyInstance,
  opts: { deps?: TwilioSmsInboundDeps } = {}
): Promise<void> {
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_request: FastifyRequest, body: string, done) => {
      const params: Record<string, string> = {};
      for (const [key, value] of new URLSearchParams(body)) params[key] = value;
      done(null, params);
    }
  );

  app.post(TWILIO_SMS_INBOUND_PATH, async (request, reply) => {
    const log = request.log;

    let deps: TwilioSmsInboundDeps;
    try {
      if (opts.deps) {
        deps = opts.deps;
      } else {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { verifyTwilioSignature } = require("../lib/twilioSignature");
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { supabase } = require("../lib/supabase");
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { resolveConfiguredProviders } = require("../lib/notificationProviders");
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { isValidE164PhoneNumber } = require("../config/fixedAllowlists");
        let alertSms: SmsProvider | null = null;
        try {
          alertSms = resolveConfiguredProviders().sms;
        } catch (err) {
          log.error({ err: err instanceof Error ? err.message : String(err) }, "twilio-sms-inbound: SMS provider could not be resolved — opt-outs will be recorded, not texted");
        }
        const rawPhone = (process.env.OPERATOR_ALERT_PHONE ?? "").trim();
        deps = {
          verifyTwilioSignature,
          supabase,
          twilioAuthToken: (process.env.TWILIO_AUTH_TOKEN ?? "").trim(),
          alertSms,
          operatorPhone: isValidE164PhoneNumber(rawPhone) ? rawPhone : null,
        };
      }
    } catch (err) {
      log.error({ err: err instanceof Error ? err.message : String(err) }, "twilio-sms-inbound route misconfigured");
      return reply.code(500).send({ error: "internal error" });
    }
    const now = deps.now ?? (() => new Date());

    if (deps.twilioAuthToken.trim() === "") {
      log.error("twilio-sms-inbound refused: TWILIO_AUTH_TOKEN is not configured");
      return reply.code(503).send({ error: "not configured" });
    }

    const params =
      typeof request.body === "object" && request.body !== null ? (request.body as Record<string, string>) : {};
    const url = `${request.protocol}://${request.headers.host ?? ""}${request.url}`;
    const signatureResult = deps.verifyTwilioSignature({
      signatureHeader: request.headers["x-twilio-signature"] as string | undefined,
      url,
      params,
      authToken: deps.twilioAuthToken,
    });
    if (!signatureResult.valid) {
      log.warn({ reason: signatureResult.reason }, "rejected twilio-sms-inbound: signature verification failed");
      return reply.code(403).send({ error: "signature verification failed" });
    }

    const from = typeof params.From === "string" ? params.From.trim() : "";
    if (!E164.test(from)) {
      log.warn("rejected twilio-sms-inbound: missing or non-E.164 From");
      return reply.code(400).send({ error: "malformed request" });
    }
    const keyword = classifyOptOutKeyword(params.Body);
    const last2 = from.slice(-2);
    if (keyword === null) {
      // Not an opt-out/opt-in. The body is never logged (it could be
      // anything a member of the public typed).
      log.info({ fromEndsIn: last2 }, "twilio-sms-inbound: non-keyword message ignored");
      return reply.code(200).header("content-type", TWIML_CONTENT_TYPE).send(EMPTY_TWIML);
    }
    const rawKeyword = typeof params.Body === "string" ? params.Body.trim().slice(0, 20) : null;
    const at = now();

    if (keyword === "opt_out") {
      const recorded = await recordSmsOptOut(deps.supabase, { phone: from, source: "inbound_stop", keyword: rawKeyword, now: at });
      if (!recorded.ok) {
        // 500 so Twilio's debugger shows it; the log is the durable record.
        log.error({ fromEndsIn: last2, err: recorded.error }, "twilio-sms-inbound: STOP could NOT be recorded");
        return reply.code(500).send({ error: "internal error" });
      }
    } else {
      const revoked = await revokeSmsOptOut(deps.supabase, { phone: from, keyword: rawKeyword, now: at });
      if (!revoked.ok) {
        log.error({ fromEndsIn: last2, err: revoked.error }, "twilio-sms-inbound: START could NOT be recorded");
        return reply.code(500).send({ error: "internal error" });
      }
      if (!revoked.existed) {
        log.info({ fromEndsIn: last2 }, "twilio-sms-inbound: START from a number that was not opted out — nothing to lift");
        return reply.code(200).header("content-type", TWIML_CONTENT_TYPE).send(EMPTY_TWIML);
      }
    }

    // Who is this? A business's notification recipient, the operator, or
    // nobody we text (a wrong number replying STOP to nothing).
    const { data: businesses, error: lookupError } = await deps.supabase
      .from("businesses")
      .select("business_id, name")
      .eq("notification_recipient_phone", from);
    if (lookupError) log.error({ err: lookupError.message }, "twilio-sms-inbound: business lookup failed — alert will not name the client");
    const businessNames = (businesses ?? []).map((b) => b.name).filter((n): n is string => typeof n === "string" && n !== "");
    const isOperator = deps.operatorPhone !== null && from === deps.operatorPhone;

    log.error(
      { keyword, fromEndsIn: last2, businessIds: (businesses ?? []).map((b) => b.business_id), isOperator },
      keyword === "opt_out"
        ? "twilio-sms-inbound: STOP recorded — lead texts to this number are blocked until START"
        : "twilio-sms-inbound: START recorded — lead texts to this number resume"
    );

    if (isOperator) {
      if (keyword === "opt_out") {
        log.error({}, "twilio-sms-inbound: the OPERATOR_ALERT_PHONE itself opted out — NO operator alert or drift text can be delivered until it replies START; the notifications cron will mark its runs failed");
      }
      return reply.code(200).header("content-type", TWIML_CONTENT_TYPE).send(EMPTY_TWIML);
    }
    if (deps.operatorPhone === null) {
      log.error({}, "twilio-sms-inbound: no valid OPERATOR_ALERT_PHONE on the web service — opt-out recorded but nobody texted");
      return reply.code(200).header("content-type", TWIML_CONTENT_TYPE).send(EMPTY_TWIML);
    }
    try {
      const enqueued = await enqueueOperatorAlert(deps.supabase, {
        dedupeKey: `sms-${keyword}:${from}:${at.toISOString().slice(0, 16)}`,
        kind: keyword === "opt_out" ? "sms_opt_out" : "sms_opt_in",
        recipient: deps.operatorPhone,
        body: composeOptOutOperatorAlert({ kind: keyword, businessNames, phoneLast2: last2, at }),
      });
      if (deps.alertSms === null) {
        log.error({ alertId: enqueued.alertId }, "twilio-sms-inbound: operator alert queued but no SMS channel on the web service — the notifications cron will send it");
      } else {
        await deliverOperatorAlertNow({ supabase: deps.supabase, sms: deps.alertSms, alertId: enqueued.alertId, log });
      }
    } catch (err) {
      log.error({ err: err instanceof Error ? err.message : String(err) }, "twilio-sms-inbound: operator alert could not be queued");
    }
    return reply.code(200).header("content-type", TWIML_CONTENT_TYPE).send(EMPTY_TWIML);
  });
}
