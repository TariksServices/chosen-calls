import type { FastifyInstance } from "fastify";
// Type-only import — erased entirely at compile time, so this never
// triggers src/lib/supabase.ts's module-level code (and its fail-closed
// throw on a missing credential) just by importing this file. The actual
// runtime access goes through a dynamic require() inside the route
// handler below, same reasoning as initializeConfig()'s require() pattern.
import type { SupabaseConnectivityState } from "../lib/supabase";

export type ConfigState = { status: "ok" } | { status: "error"; message: string };

let configState: ConfigState = {
  status: "error",
  message: "initializeConfig() has not been called yet.",
};

// Whether the full error message is allowed in the HTTP response body.
// Set once by initializeConfig(), from the same local/dev classification
// src/index.ts already used to decide whether to load .env — never
// recomputed later, since by then a loaded .env could have changed
// process.env and made a fresh recomputation unreliable.
let detailedErrorsAllowed = false;

// Loads and validates config.ts exactly once. Deliberately a plain require()
// call inside a function body (not a static top-level import) so the throw
// config.ts performs on invalid/unapproved configuration can actually be
// caught here, rather than crashing before any error handling runs. Must be
// called from src/index.ts before the server starts listening.
export function initializeConfig(options: { exposeDetailedErrors: boolean }): ConfigState {
  detailedErrorsAllowed = options.exposeDetailedErrors;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require("../config/config");
    configState = { status: "ok" };
  } catch (err) {
    configState = {
      status: "error",
      message: err instanceof Error ? err.message : String(err),
    };
  }
  return configState;
}

// Read-only access to the current state, for the request-level guard hook
// in src/index.ts that blocks every route but /health while config is
// invalid.
export function getConfigState(): ConfigState {
  return configState;
}

// No module-level Supabase state cache here anymore — the cache (short
// TTL, re-probed on expiry) lives in src/lib/supabase.ts itself
// (getSupabaseConnectivityState()), and the /health route handler below
// calls it fresh on every request. This file only defines the pure
// response-building function and a fallback state shape for when that
// module can't even be loaded (see healthRoutes below).
type SupabaseState = SupabaseConnectivityState | { status: "unknown" };

// Pure and synchronous, so it's testable with fabricated states and no
// running server or HTTP request required. The HTTP response never
// includes a raw exception message unless exposeDetailedErrors is true —
// no internal paths, env var names, approval state, fingerprint values, or
// Supabase error detail leak over the network in staging/production. The
// full message is always logged server-side by the caller (see
// src/index.ts), regardless of what's returned here.
//
// Overall status/HTTP code is "ok"/200 only when BOTH config and Supabase
// are ok — this is the actual point of tracking Supabase state here at
// all: a local/test environment with valid config but an unreachable
// database must not report itself healthy. Supabase state passed in here
// is re-probed per-request by the caller (a short-TTL cache, not
// startup-time-only), so this reflects CURRENT reachability within a
// bounded staleness window, not a snapshot from whenever the process booted.
export function getHealthResponse(
  configState: ConfigState,
  supabaseState: SupabaseState,
  options: { exposeDetailedErrors: boolean }
): { statusCode: number; body: Record<string, unknown> } {
  const timestamp = new Date().toISOString();
  const overallOk = configState.status === "ok" && supabaseState.status === "ok";

  const body: Record<string, unknown> = {
    status: overallOk ? "ok" : "error",
    config: configState.status === "ok" ? "valid" : "invalid",
    database:
      supabaseState.status === "ok"
        ? "reachable"
        : supabaseState.status === "unknown"
          ? "unknown"
          : "unreachable",
    timestamp,
  };

  if (!overallOk && options.exposeDetailedErrors) {
    const messages: string[] = [];
    if (configState.status === "error") messages.push(configState.message);
    if (supabaseState.status === "error") messages.push(supabaseState.message);
    if (messages.length > 0) {
      body.message = messages.join(" | ");
    }
  }

  return { statusCode: overallOk ? 200 : 503, body };
}

export async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get("/health", async (_request, reply) => {
    // Dynamic require() inside the handler, not a static top-level import
    // (see the type-only import note above) — re-run on every request, so
    // this reflects current Supabase state rather than a value cached once
    // at server startup. Cheap in practice: getSupabaseConnectivityState()
    // has its own short-TTL cache, so most calls here don't trigger a
    // fresh database query, only whichever request happens to land after
    // the cache expires.
    let supabaseState: SupabaseState;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { getSupabaseConnectivityState } = require("../lib/supabase");
      supabaseState = await getSupabaseConnectivityState();
    } catch (err) {
      // Only reachable if requiring the module itself threw — a missing
      // or blank Supabase credential.
      supabaseState = { status: "error", message: err instanceof Error ? err.message : String(err) };
    }

    const { statusCode, body } = getHealthResponse(configState, supabaseState, {
      exposeDetailedErrors: detailedErrorsAllowed,
    });

    // Approved-config vs. businesses-row consistency (audit #15),
    // re-checked on every probe so drift introduced AFTER boot is
    // surfaced by platform health monitoring, not just at the next
    // deploy. Only runs when config and the database are both healthy —
    // there is nothing meaningful to compare otherwise. Degrades the
    // response to 503 only where the readiness gate is in force
    // (staging/production); development reports without degrading.
    const finalStatusCode = statusCode;
    if (configState.status === "ok" && supabaseState.status === "ok") {
      try {
        // Per-business signed approved configs (multi-tenant gate,
        // 20260825100000): /health reports a signature census. An
        // invalid/unsigned business is reported — and is fail-closed at
        // its own use sites — but does NOT 503 the whole service: that
        // global blast radius is exactly what this design removed.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { supabase } = require("../lib/supabase");
        const {
          getApprovedConfigHmacKey,
          verifyBusinessSignature,
          SIGNED_BUSINESS_SELECT,
          // eslint-disable-next-line @typescript-eslint/no-require-imports
        } = require("../lib/approvedConfigSignature");
        const hmacKey = getApprovedConfigHmacKey();
        const { data: rows, error } = await supabase.from("businesses").select(SIGNED_BUSINESS_SELECT);
        if (error) throw new Error(error.message);
        const statuses = (rows ?? []).map((row: { business_id: string }) => {
          const verdict = verifyBusinessSignature(row as never, hmacKey);
          return { business_id: row.business_id, signature: verdict.ok ? "valid" : verdict.reason };
        });
        const allValid = statuses.length > 0 && statuses.every((s: { signature: string }) => s.signature === "valid");
        body.approved_config = allValid ? "consistent" : "mismatch";
        // Counts always; per-business ids only where detailed errors are
        // allowed — /health is public, and tenant identifiers are not.
        body.approved_config_summary = {
          valid: statuses.filter((s: { signature: string }) => s.signature === "valid").length,
          not_valid: statuses.filter((s: { signature: string }) => s.signature !== "valid").length,
        };
        if (detailedErrorsAllowed) {
          body.approved_config_businesses = statuses;
        }
      } catch (err) {
        body.approved_config = "error";
        if (detailedErrorsAllowed) {
          body.approved_config_detail = err instanceof Error ? err.message : String(err);
        }
      }

      // Live ElevenLabs agent vs. approved state (audit #1/#2, fourth
      // pass; enforcement semantics revised fifth pass): version binding,
      // prompt content, disclosure greeting, and the platform's OWN
      // recording/retention settings — checked through a 10-minute cache.
      // Blocking follows liveAgentStateBlocks(): proven mismatch or
      // missing key blocks immediately under the gate; a transient check
      // failure only after the bounded grace window — see
      // src/lib/liveAgentConsistency.ts's header. Reported in the body,
      // never as a 503 (see below).
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { readinessGateRequired } = require("../config/config");
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { supabase } = require("../lib/supabase");
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { peekLiveAgentConsistency, liveAgentStateBlocks, LIVE_AGENT_MAX_STALE_MS } = require("../lib/liveAgentConsistency");
        // Never awaits ElevenLabs (2026-10-09): the last verdict, refreshed
        // in the background — see peekLiveAgentConsistency.
        const peeked = peekLiveAgentConsistency({
          supabase,
          apiKey: process.env.ELEVENLABS_API_KEY ?? null,
        });
        if (peeked === null) {
          // First check since this instance started is still running.
          body.live_agent = "checking";
        } else {
          const liveAgent = peeked.result;
          if (peeked.ageMs >= LIVE_AGENT_MAX_STALE_MS) {
            body.live_agent_stale_minutes = Math.floor(peeked.ageMs / 60_000);
          }
          body.live_agent = liveAgent.status === "ok" ? "consistent" : liveAgent.status;
          if (liveAgent.status !== "ok" && detailedErrorsAllowed) {
            body.live_agent_detail = liveAgent.status === "mismatch" ? liveAgent.problems : liveAgent.message;
          }
          // 2026-09-15 (outage): this used to be a 503. Render treats a
          // failing health check as a dead instance and stops routing to
          // it — so a proven agent drift took down EVERY route, including
          // the Google Voice front door (which the drift gate deliberately
          // exempts), for as long as the drift lasted. The instance is
          // alive and the request-level gate in src/index.ts already
          // refuses the calls that must be refused; /health now reports
          // the drift loudly in the body and stays 200. Config and
          // database failures still 503 above (nothing can serve then).
          if (readinessGateRequired && liveAgentStateBlocks(liveAgent)) {
            body.status = "degraded";
            body.live_agent_blocking = true;
          }
        }
      } catch (err) {
        body.live_agent = "error";
        if (detailedErrorsAllowed) {
          body.live_agent_detail = err instanceof Error ? err.message : String(err);
        }
      }
    }

    // Operator-alert plumbing (review pass 16, #3): the env that lets
    // this service and the crons reach the operator. Informational —
    // never a 503 (a missing alert phone must not block calls) — but
    // visible on every probe instead of only in a cron's log line, which
    // is where OPERATOR_ALERT_PHONE's six-day absence hid.
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { isValidE164PhoneNumber } = require("../config/fixedAllowlists");
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { smsStatusCallbackUrl } = require("../lib/notificationProviders");
      const smsProvider = (process.env.NOTIFICATION_SMS_PROVIDER ?? "none").trim().toLowerCase();
      const operatorPhone = (process.env.OPERATOR_ALERT_PHONE ?? "").trim();
      let receipts: string;
      try {
        receipts = smsStatusCallbackUrl() === null ? "missing" : "configured";
      } catch {
        receipts = "invalid";
      }
      body.operator_alerts = {
        sms_channel: smsProvider === "twilio" ? "configured" : "missing",
        operator_phone: isValidE164PhoneNumber(operatorPhone) ? "valid" : "missing",
        delivery_receipts: receipts,
      };
    } catch (err) {
      body.operator_alerts = "error";
      if (detailedErrorsAllowed) body.operator_alerts_detail = err instanceof Error ? err.message : String(err);
    }

    // Notification backlog (review pass 19, #5): pending-and-due rows
    // older than 30 minutes mean the sender is not delivering. Reported
    // here on every probe; informational (never a 503).
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { checkNotificationBacklog } = require("../lib/notificationBacklog");
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { supabase } = require("../lib/supabase");
      const backlog = await checkNotificationBacklog(supabase);
      if ("error" in backlog) {
        body.notification_backlog = "error";
        if (detailedErrorsAllowed) body.notification_backlog_detail = backlog.error;
      } else {
        body.notification_backlog = { overdue_pending: backlog.overdue, oldest_age_minutes: backlog.oldestAgeMinutes };
        if (backlog.overdue > 0) {
          body.status = "degraded";
          body.notification_backlog_detail = backlog.problems[0];
        }
      }
    } catch (err) {
      body.notification_backlog = "error";
      if (detailedErrorsAllowed) body.notification_backlog_detail = err instanceof Error ? err.message : String(err);
    }

    reply.code(finalStatusCode);
    return body;
  });
}
