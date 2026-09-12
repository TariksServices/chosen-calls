/**
 * Twilio SMS delivery-receipt webhook (2026-09-11).
 *
 * Why: at 09:44 ET today a lead text was handed to Twilio, accepted, and
 * then refused by the recipient's carrier as spam (error 30007). The
 * notifications row said "sent" — which only ever meant "the provider
 * took it" — and nothing anywhere noticed. A client losing a lead and
 * never knowing is the worst outcome this product can have. Every SMS
 * the sender posts now carries a StatusCallback pointing here
 * (PUBLIC_BASE_URL + /webhooks/twilio-sms-status, see
 * smsStatusCallbackUrl in src/lib/notificationProviders.ts), and Twilio
 * POSTs each status change: queued, sending, sent, delivered,
 * undelivered, failed.
 *
 * What it does with a receipt:
 *   - Authenticates it exactly like the front door: X-Twilio-Signature
 *     over the reconstructed URL + form params, keyed by
 *     TWILIO_AUTH_TOKEN. Forged receipts (403) can't mark anything.
 *   - Applies it through apply_sms_delivery_receipt() (20260911100000),
 *     keyed by the Twilio Message SID we stored as provider_message_id.
 *     The function is fenced on the row's current state, so duplicate
 *     and out-of-order callbacks are no-ops — a receipt can only ever
 *     move a row forward. Unknown SIDs (operator probes sent outside the
 *     outbox, another account's messages) are ignored with a 204.
 *   - On the FIRST transition to 'undelivered' it ENQUEUES a text to
 *     the operator (OPERATOR_ALERT_PHONE) in the operator_alerts outbox
 *     (src/lib/operatorAlerts.ts, review pass 16 #2), keyed per
 *     notification so a repeat is a no-op, then tries to deliver it at
 *     once; whatever fails is retried by the notifications cron with
 *     backoff. The text names the business and the call's send time so
 *     a human re-contacts the client the same hour. The lead row keeps
 *     failure_reason with Twilio's error for the dashboard. It is NOT
 *     re-queued: the same content into the same carrier filter bounces
 *     again and burns the sending number's reputation; the compact SMS
 *     body (notificationMessage.ts) is the content-side fix.
 *
 * Gates: the config and Supabase gates in src/index.ts apply. The
 * LIVE-AGENT DRIFT gate does NOT (same exemption as the front door):
 * Twilio delivers a receipt once and does not retry a 5xx, so refusing
 * it under drift would recreate the silent loss this route exists to
 * end — and it touches no caller data, only a delivery status.
 *
 * Twilio's receipt fields used: MessageSid, MessageStatus, ErrorCode
 * (only on undelivered/failed). Nothing else is read or stored.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import type { supabase as SupabaseClientInstance } from "../lib/supabase";
import type { verifyTwilioSignature as VerifyTwilioSignatureFn } from "../lib/twilioSignature";
import type { SmsProvider } from "../lib/notificationProviders";
import { enqueueOperatorAlert, deliverOperatorAlertNow } from "../lib/operatorAlerts";

export const TWILIO_SMS_STATUS_PATH = "/webhooks/twilio-sms-status";

// Every status Twilio documents for a message resource; anything outside
// the state-changing trio is informational. partially_delivered and the
// inbound-only pair were missing in the first cut (review pass 16, #10)
// and would have been refused with a 400.
const TWILIO_MESSAGE_STATUSES = new Set([
  "queued", "accepted", "scheduled", "sending", "sent", "delivered", "partially_delivered",
  "undelivered", "failed", "canceled", "read", "receiving", "received",
]);

export type TwilioSmsStatusDeps = {
  verifyTwilioSignature: typeof VerifyTwilioSignatureFn;
  twilioAuthToken: string;
  supabase: typeof SupabaseClientInstance;
  // null = no operator channel; the receipt is still applied and the
  // undelivered case is logged at error level.
  alertSms: SmsProvider | null;
  operatorPhone: string | null;
  now?: () => Date;
};

// GSM-7-safe by construction (plain hyphens, no emoji). Names the
// business and the send time so the operator knows which client to
// call and which dashboard row to open; never the caller's details.
export function composeUndeliveredOperatorSms(args: {
  businessName: string;
  sentTimeIso: string | null;
  providerStatus: string;
  errorCode: string | null;
  now: Date;
}): string {
  const stamp = args.now.toISOString().replace("T", " ").slice(0, 16) + " UTC";
  const sentAt = args.sentTimeIso === null ? "unknown time" : args.sentTimeIso.replace("T", " ").slice(0, 16) + " UTC";
  return [
    `Chosen Calls ALERT (${stamp}): a lead text to ${args.businessName} was NOT delivered.`,
    `Carrier/provider result: ${args.providerStatus}${args.errorCode !== null ? ` (Twilio error ${args.errorCode})` : ""}. Sent at ${sentAt}.`,
    "The row is marked undelivered and is NOT auto-retried. Open the call in the dashboard and reach the client another way now.",
    "Reply STOP to opt out.",
  ].join("\n");
}

export async function twilioSmsStatusRoutes(
  app: FastifyInstance,
  opts: { deps?: TwilioSmsStatusDeps } = {}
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

  app.post(TWILIO_SMS_STATUS_PATH, async (request, reply) => {
    const log = request.log;

    let deps: TwilioSmsStatusDeps;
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
          log.error({ err: err instanceof Error ? err.message : String(err) }, "twilio-sms-status: SMS provider could not be resolved — undelivered receipts will be logged, not texted");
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
      log.error({ err: err instanceof Error ? err.message : String(err) }, "twilio-sms-status route misconfigured");
      return reply.code(500).send({ error: "internal error" });
    }

    if (deps.twilioAuthToken.trim() === "") {
      log.error("twilio-sms-status refused: TWILIO_AUTH_TOKEN is not configured");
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
      log.warn({ reason: signatureResult.reason }, "rejected twilio-sms-status: signature verification failed");
      return reply.code(403).send({ error: "signature verification failed" });
    }

    const messageSid = typeof params.MessageSid === "string" ? params.MessageSid.trim() : "";
    const status = typeof params.MessageStatus === "string" ? params.MessageStatus.trim().toLowerCase() : "";
    if (!/^SM[0-9a-f]{32}$/i.test(messageSid) || !TWILIO_MESSAGE_STATUSES.has(status)) {
      log.warn({ statusKnown: TWILIO_MESSAGE_STATUSES.has(status) }, "rejected twilio-sms-status: missing/malformed MessageSid or MessageStatus");
      return reply.code(400).send({ error: "malformed request" });
    }
    const errorCode = typeof params.ErrorCode === "string" && params.ErrorCode.trim() !== "" ? params.ErrorCode.trim() : null;

    const { data, error } = await deps.supabase.rpc("apply_sms_delivery_receipt", {
      p_provider_message_id: messageSid,
      p_provider_status: status,
      p_error_code: errorCode,
      p_error_message: null,
    });
    if (error) {
      // 500 so the failure is visible in Twilio's debugger; Twilio does
      // not retry, so the log line is the durable record.
      log.error({ err: error.message, messageSid, status }, "twilio-sms-status: receipt could not be applied");
      return reply.code(500).send({ error: "internal error" });
    }
    const row = Array.isArray(data) && data.length > 0 ? data[0] : null;
    if (row === null) {
      log.info({ messageSid, status }, "twilio-sms-status: no outbox row for this Message SID — ignored");
      return reply.code(204).send();
    }
    if (row.transition === "delivered") {
      log.info({ notificationId: row.notification_id, businessId: row.business_id }, "twilio-sms-status: delivery confirmed");
      return reply.code(204).send();
    }
    if (row.transition !== "undelivered") {
      return reply.code(204).send();
    }

    // First transition to undelivered — make it loud, durably.
    log.error(
      { notificationId: row.notification_id, businessId: row.business_id, callId: row.call_id, providerStatus: status, errorCode },
      "twilio-sms-status: LEAD TEXT NOT DELIVERED — row marked undelivered; operator alert follows"
    );
    if (deps.operatorPhone === null) {
      // Nothing can be queued without a destination. Loud, but this is
      // the configuration gap /health and the crons now also report.
      log.error(
        { notificationId: row.notification_id, smsChannelConfigured: deps.alertSms !== null },
        "twilio-sms-status: operator alert NOT queued — no valid E.164 OPERATOR_ALERT_PHONE on the WEB service"
      );
      return reply.code(204).send();
    }
    let businessName = "a client";
    const { data: business } = await deps.supabase.from("businesses").select("name").eq("business_id", row.business_id).maybeSingle();
    if (business && typeof business.name === "string" && business.name.trim() !== "") businessName = business.name;
    const body = composeUndeliveredOperatorSms({
      businessName,
      sentTimeIso: row.sent_time,
      providerStatus: status,
      errorCode,
      now: (deps.now ?? (() => new Date()))(),
    });
    let queued: { alertId: string; created: boolean };
    try {
      queued = await enqueueOperatorAlert(deps.supabase, {
        dedupeKey: `sms-undelivered:${row.notification_id}`,
        kind: "sms_undelivered",
        recipient: deps.operatorPhone,
        body,
      });
    } catch (err) {
      log.error({ notificationId: row.notification_id, err: err instanceof Error ? err.message : String(err) }, "twilio-sms-status: operator alert could NOT be queued");
      return reply.code(204).send();
    }
    if (!queued.created) {
      log.info({ notificationId: row.notification_id, alertId: queued.alertId }, "twilio-sms-status: operator alert already queued for this notification");
      return reply.code(204).send();
    }
    if (deps.alertSms === null) {
      log.error({ alertId: queued.alertId }, "twilio-sms-status: operator alert queued but no SMS channel on the WEB service — the notifications cron will send it");
      return reply.code(204).send();
    }
    await deliverOperatorAlertNow({ supabase: deps.supabase, sms: deps.alertSms, alertId: queued.alertId, log });
    return reply.code(204).send();
  });
}
