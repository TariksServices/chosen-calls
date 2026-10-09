import { existsSync } from "node:fs";
import { resolve } from "node:path";
import dotenv from "dotenv";
import Fastify from "fastify";
import { getConfigState, getHealthResponse, healthRoutes, initializeConfig } from "./routes/health";
import { webhookRoutes } from "./routes/webhooks";
import { publicConsentRoutes } from "./routes/publicConsent";
import { twilioFrontdoorRoutes } from "./routes/twilioFrontdoor";
import { twilioSmsStatusRoutes } from "./routes/twilioSmsStatus";
import { twilioSmsInboundRoutes } from "./routes/twilioSmsInbound";

const DEFAULT_PORT = 3000;
const MIN_PORT = 1;
const MAX_PORT = 65535;
const ENV_FILE_PATH = resolve(process.cwd(), ".env");

// The only values APP_MODE/NODE_ENV can hold and still be trusted as
// "definitely local" or "definitely deployed". Anything else — a typo, an
// unrecognized value, a future value nobody's taught this file about yet —
// must NOT be guessed at either way.
const LOCAL_APP_MODES = ["development", "test"];
const DEPLOYED_APP_MODES = ["staging", "production"];
const LOCAL_NODE_ENVS = ["development", "test"];
const DEPLOYED_NODE_ENVS = ["production"];

type EnvironmentClassification =
  { kind: "local" } | { kind: "deployed" } | { kind: "ambiguous"; reason: string };

function describeEnvValue(raw: string | undefined): string {
  return raw === undefined || raw.trim() === "" ? "(unset)" : `"${raw}"`;
}

// Classifies the REAL, pre-.env environment as local, deployed, or
// ambiguous — read directly from process.env before any .env file is ever
// touched, so a local .env can never influence its own permission to load.
//
// This fails CLOSED: local is only ever returned for a confidently
// recognized local signal. An unfamiliar value on either variable, or the
// two disagreeing with each other, is "ambiguous" — never silently treated
// as local. The default for "I don't know what this environment is" is
// always "assume production," never "assume local."
function classifyEnvironment(): EnvironmentClassification {
  const rawAppMode = process.env.APP_MODE;
  const rawNodeEnv = process.env.NODE_ENV;
  const appMode = rawAppMode?.trim().toLowerCase();
  const nodeEnv = rawNodeEnv?.trim().toLowerCase();

  const appModeAbsent = appMode === undefined || appMode === "";
  const nodeEnvAbsent = nodeEnv === undefined || nodeEnv === "";
  const appModeIsLocal = !appModeAbsent && LOCAL_APP_MODES.includes(appMode);
  const appModeIsDeployed = !appModeAbsent && DEPLOYED_APP_MODES.includes(appMode);
  const nodeEnvIsLocal = !nodeEnvAbsent && LOCAL_NODE_ENVS.includes(nodeEnv);
  const nodeEnvIsDeployed = !nodeEnvAbsent && DEPLOYED_NODE_ENVS.includes(nodeEnv);

  // Both explicitly set, and both recognized as local. Note there is no
  // "both absent → local" case: an environment with neither marker set is
  // NOT confidently local — it falls through to "ambiguous" below, which is
  // handled identically to "deployed" (see loadLocalEnvFileIfApplicable).
  if (appModeIsLocal && nodeEnvIsLocal) {
    return { kind: "local" };
  }
  // Confidently deployed: at least one variable explicitly says so, and the
  // other doesn't contradict it (absent, or also deployed).
  if (appModeIsDeployed && (nodeEnvAbsent || nodeEnvIsDeployed)) {
    return { kind: "deployed" };
  }
  if (nodeEnvIsDeployed && (appModeAbsent || appModeIsDeployed)) {
    return { kind: "deployed" };
  }

  // Everything else: both variables absent, an unfamiliar value on one or
  // both, or a genuine local-vs-deployed mismatch between them (e.g.
  // APP_MODE=development with NODE_ENV=production). Refuse to guess.
  return {
    kind: "ambiguous",
    reason:
      `APP_MODE=${describeEnvValue(rawAppMode)}, NODE_ENV=${describeEnvValue(rawNodeEnv)} — cannot confidently identify this environment as local. ` +
      `Recognized local values: ${LOCAL_APP_MODES.join(", ")}. Recognized deployed values: ${DEPLOYED_APP_MODES.join(", ")}.`,
  };
}

// Loads a local .env file into process.env — but ONLY for a confidently
// local environment, and only from this clearly-labeled function, never
// unconditionally. Must run (or be skipped/thrown) before config.ts is ever
// imported, so this is always the very first thing main() does. Returns
// whether the environment was confidently local, so the caller can gate
// how much error detail /health is allowed to expose later.
function loadLocalEnvFileIfApplicable(): boolean {
  const classification = classifyEnvironment();

  if (classification.kind === "local") {
    // A no-op if no .env file exists.
    dotenv.config();
    return true;
  }

  // "deployed" and "ambiguous" are handled identically from here down: no
  // .env loading either way, and — the one thing that can still make either
  // of them fail loudly — a stray .env file actually present is treated as
  // a deployment mistake, not silently ignored, since it could mask a real
  // problem (leftover build artifact, accidentally-shipped secrets, etc.).
  if (existsSync(ENV_FILE_PATH)) {
    const why =
      classification.kind === "ambiguous"
        ? classification.reason.replace(/\.$/, "")
        : `this looks like a deployed environment (NODE_ENV=${describeEnvValue(process.env.NODE_ENV)}, APP_MODE=${describeEnvValue(process.env.APP_MODE)})`;
    throw new Error(
      `Refusing to start: a .env file exists at "${ENV_FILE_PATH}" but ${why}. Staging/production must get real environment variables from the hosting platform, never a committed .env file — remove it, or set APP_MODE/NODE_ENV explicitly to a recognized local value if this is actually local development.`
    );
  }
  return false;
}

// Unset entirely falls back to DEFAULT_PORT — that's a normal, deliberate
// default. Anything else that isn't a valid port number (non-numeric,
// empty string, zero, negative, out of range) fails startup instead of
// silently falling back.
function parsePort(raw: string | undefined): number {
  if (raw === undefined) {
    return DEFAULT_PORT;
  }
  if (raw.trim() === "") {
    throw new Error(
      `Invalid value for PORT: "" (empty). Must be a whole number between ${MIN_PORT} and ${MAX_PORT}, or unset to use the default of ${DEFAULT_PORT}.`
    );
  }
  const parsed = Number(raw);
  if (
    !Number.isFinite(parsed) ||
    !Number.isInteger(parsed) ||
    parsed < MIN_PORT ||
    parsed > MAX_PORT
  ) {
    throw new Error(
      `Invalid value for PORT: "${raw}". Must be a whole number between ${MIN_PORT} and ${MAX_PORT}.`
    );
  }
  return parsed;
}

type InfraCheckState = { status: "ok" } | { status: "error"; message: string };

// Mirrors initializeConfig()'s try/catch-around-require pattern (see
// src/routes/health.ts) — a plain require() inside a function body, not a
// static top-level import, so the fail-closed throw src/lib/supabase.ts
// performs on a missing/blank credential can actually be caught here,
// rather than crashing before main() ever runs (which a static top-level
// import would do). Beyond the credential presence check, this awaits
// src/lib/supabase.ts's own cached getSupabaseConnectivityState(), which
// performs a real per-table query (every expected table, not just
// `calls`) — so a revoked key, wrong project, an anon key mistakenly used
// in place of the service role key, or a partially-applied migration is
// caught here too, not just "two strings were non-blank." Caching lives
// in supabase.ts itself (a short TTL, re-probed on expiry) — calling this
// repeatedly (startup, then again from the onRequest hook and /health
// below) does not mean a fresh query every single call.
async function getSupabaseReadiness(): Promise<InfraCheckState> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getSupabaseConnectivityState } = require("./lib/supabase");
    return await getSupabaseConnectivityState();
  } catch (err) {
    // Only reachable if requiring the module itself threw — a missing or
    // blank credential. getSupabaseConnectivityState() never throws on its
    // own; it always resolves to a { status } object.
    return { status: "error", message: err instanceof Error ? err.message : String(err) };
  }
}

async function main(): Promise<void> {
  const isLocalEnvironment = loadLocalEnvFileIfApplicable();

  // config.ts must load and validate before anything that depends on it
  // runs.
  const configState = initializeConfig({ exposeDetailedErrors: isLocalEnvironment });

  // Supabase readiness is infrastructure wiring, not pilot business
  // config — deliberately checked separately from config.ts (same
  // separation src/index.ts already draws for PORT) rather than folded
  // into config.ts's own validation. Awaited at startup, not deferred
  // until a future webhook handler first tries to use it. This populates
  // supabase.ts's own connectivity cache, so the very first /health hits
  // right after boot don't need a fresh probe — later ones do, once the
  // cache's short TTL expires (see src/lib/supabase.ts).
  const supabaseState = await getSupabaseReadiness();

  // Approved-config vs. live businesses-row consistency (audit #15): the
  // readiness gate approves ENV values, webhook processing routes with
  // the DATABASE row — nothing else proves they're the same reality. In
  // staging/production a mismatch refuses startup (same fail-closed
  // posture, and the same exit-loudly reasoning, as the config-invalid
  // branch below); in development it warns. Wrapped so a failure of the
  // CHECK ITSELF (module load, query) degrades identically — an
  // unverifiable approved-vs-effective state is not a healthy one.
  if (configState.status === "ok" && supabaseState.status === "ok") {
    try {
      // Multi-tenant gate (20260825100000): startup validates the HMAC
      // KEY (a missing/invalid key in a gated environment means no
      // business signature can ever verify — refuse loudly), then logs a
      // per-business signature census. Individual businesses are NOT
      // gated here: enforcement is per-tenant at every use site (webhook
      // route, sender, reconciliation), so an unsigned business
      // fail-closes alone without taking the service down for others.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { readinessGateRequired } = require("./config/config");
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { supabase } = require("./lib/supabase");
      const {
        getApprovedConfigHmacKey,
        verifyBusinessSignature,
        SIGNED_BUSINESS_SELECT,
        // eslint-disable-next-line @typescript-eslint/no-require-imports
      } = require("./lib/approvedConfigSignature");
      let hmacKey: string;
      try {
        hmacKey = getApprovedConfigHmacKey();
      } catch (keyErr) {
        const message = keyErr instanceof Error ? keyErr.message : String(keyErr);
        if (readinessGateRequired) {
          console.error(`Refusing to start: ${message}`);
          process.exit(1);
        }
        throw keyErr;
      }
      const { data: rows, error } = await supabase.from("businesses").select(SIGNED_BUSINESS_SELECT);
      if (error) throw new Error(error.message);
      for (const row of rows ?? []) {
        const verdict = verifyBusinessSignature(row, hmacKey);
        if (!verdict.ok) {
          console.warn(
            `[startup] business ${row.business_id} approved-config signature: ${verdict.reason} — this business is fail-closed at every use site until approve:business is run`
          );
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[startup] approved-config signature census could not run: ${message}`);
    }
  }

  // A deployed (staging/production) or ambiguous environment — anything
  // that isn't confidently local, same fail-closed split classifyEnvironment()
  // already uses elsewhere in this file — must NOT keep the process alive
  // in a degraded, health-check-only state when config is invalid.
  //
  // Typical PaaS platforms (Render, Railway, etc.) default to process/port-
  // level monitoring: "is something listening on $PORT" — not a
  // content-aware HTTP health check that reads the response body/status
  // code. A platform-level HTTP health check pointed at /health, configured
  // to treat a non-2xx response as unhealthy, is an opt-in feature an
  // operator has to set up — without it, a process that stays up and
  // merely serves 503s from /health looks perfectly healthy to basic
  // uptime/process monitoring. The failure is real but invisible to the
  // one thing actually watching.
  //
  // Exiting loudly, with a non-zero code, is the one signal guaranteed to
  // be observed regardless of whether an operator has configured anything
  // beyond the platform's default "is the process running" check — it
  // trips a restart loop / crash alert on every platform, configured or
  // not, the same way any other unhandled startup failure would.
  //
  // Trade-off, stated plainly: this gives up the previous design's
  // benefit — a reachable, diagnosable /health endpoint that explains WHY
  // the process is down to a human or a content-aware monitor. A operator
  // with only basic process monitoring now sees "the process keeps
  // crash-looping," not "the process is up but every request fails,
  // check GET /health for the reason." The full error is still logged to
  // stderr before exit, so it's recoverable from platform logs — just not
  // from an HTTP request. Local/test environments are unaffected and keep
  // the previous degraded-mode behavior (see below), since a developer
  // debugging their own machine has no PaaS process monitor to satisfy and
  // benefits from an inspectable /health endpoint instead.
  if ((configState.status === "error" || supabaseState.status === "error") && !isLocalEnvironment) {
    if (configState.status === "error") {
      console.error(
        `Configuration failed to load in a deployed (or unrecognized, treated as deployed) environment — refusing to start.\n${configState.message}`
      );
    }
    if (supabaseState.status === "error") {
      console.error(
        `Supabase readiness check failed in a deployed (or unrecognized, treated as deployed) environment — refusing to start.\n${supabaseState.message}`
      );
    }
    process.exit(1);
  }

  // trustProxy: Render terminates TLS at its load balancer and forwards
  // with X-Forwarded-For; without this, request.ip is the balancer's
  // address for EVERY client, which collapsed the per-IP consent rate
  // limit into one global bucket (found live 2026-08-24 — the fifth
  // visitor ever would have been rate-limited). Known limitation: `true`
  // trusts the leftmost X-Forwarded-For entry, which a client can spoof
  // to rotate rate-limit buckets — acceptable because the limiter is a
  // junk-volume bound, not a security boundary (validation, the canonical
  // consent-text match, and the honeypot are the real guards; nothing
  // else in the codebase keys off request.ip).
  const server = Fastify({ logger: true, trustProxy: true });

  // HSTS (2026-08-27 security-review item, shipped with the production
  // flip): both Vercel properties already send this automatically; the
  // Render backend sent none. Render terminates TLS in front of the
  // service, so every browser-reachable response gets the header (it is
  // meaningless over plain HTTP, and Render serves none). max-age one
  // year; no includeSubDomains — the backend's onrender.com host owns
  // no subdomains, and the custom-domain properties set their own.
  server.addHook("onSend", async (_request, reply) => {
    reply.header("strict-transport-security", "max-age=31536000");
  });

  // Enforced guard, not a comment: while configuration is invalid OR
  // Supabase is unreachable, no route other than /health may run — this
  // hook runs before any route handler, on every request, regardless of
  // what gets registered below (now or in the future). A developer who
  // adds `server.register(someNewRoute)` without ever reading this file
  // still can't bypass it, because nothing here depends on them noticing a
  // comment. In practice the config half of this guard is only ever
  // reachable in a confidently-local environment now — a deployed or
  // ambiguous one with invalid config already exited above — but it stays
  // enforced unconditionally rather than relying on that exit as the only
  // line of defense.
  //
  // The Supabase half is the part that matters post-startup, not just at
  // boot: connectivity was fine when main() checked it above, but nothing
  // stops the database from becoming unreachable afterward (network
  // partition, revoked key, project paused) — startup.ts's own exit-on-
  // invalid-infra logic only ever runs once, before the server starts
  // listening. Re-checking here, on every request, via
  // getSupabaseReadiness()'s cached-with-short-TTL state (src/lib/
  // supabase.ts) is what actually keeps that promise alive for the whole
  // process lifetime, not just the first few seconds. No route in this
  // codebase depends on Supabase yet (Phase 7 builds the first one), so
  // this can't yet be observed failing anything real — but the guard
  // needs to be correct before that phase starts, not retrofitted once a
  // request silently hits a dead database client.
  server.addHook("onRequest", async (request, reply) => {
    const state = getConfigState();
    const supabaseReadiness = await getSupabaseReadiness();
    const pathname = request.url.split("?")[0];
    if (
      (state.status === "error" || supabaseReadiness.status === "error") &&
      pathname !== "/health"
    ) {
      const { statusCode, body } = getHealthResponse(state, supabaseReadiness, {
        exposeDetailedErrors: isLocalEnvironment,
      });
      // Must explicitly .send() and return the reply here — merely setting
      // .code() and returning a value from an onRequest hook does NOT stop
      // the request lifecycle the way returning from an actual route
      // handler does. Without this, the real route handler still runs and
      // its return value silently overwrites this one as the response
      // body, defeating the whole guard.
      await reply.code(statusCode).send(body);
      return reply;
    }

    // Approved-config enforcement is PER BUSINESS at use time now
    // (multi-tenant gate, 20260825100000): the webhook route verifies
    // the resolved business's signature before processing, and the
    // workers verify per row/business — an unsigned or tampered tenant
    // fail-closes alone. The global gate that remains here is the
    // LIVE-AGENT check (still single-agent until its own per-business
    // phase): a proven mismatch must stop processing, not just degrade
    // /health.
    // Review pass 14 (2026-09-09): the Google Voice front door is EXEMPT
    // from the live-agent drift gate. That route sits in the path of a
    // ringing call (Twilio abandons the call at 15 s), and the check
    // below can spend up to 15 s PER AGENT on a slow ElevenLabs API —
    // a lost live lead, with no redelivery, exactly in the "transient
    // error" case the gate itself promises to tolerate. Blocking it
    // protected nothing anyway: a direct call to the same agent line is
    // answered under drift regardless (ElevenLabs answers those without
    // us), and the route reads/writes no caller data — the webhook
    // pipeline behind it is where drift fail-closes. The config and
    // Supabase gates above still apply to it.
    // The SMS delivery-receipt receiver (2026-09-11) is exempt for the
    // same reason: Twilio posts a receipt once and does not retry, so a
    // refusal under drift recreates the silent lead loss it exists to
    // end; it touches no caller data, only a delivery status.
    // The inbound STOP/START receiver (review pass 19, #14) is exempt for
    // the same reason again: Twilio posts once, and an unrecorded STOP is
    // the silent failure it exists to end.
    const exemptFromLiveAgentGate =
      pathname === "/webhooks/twilio-frontdoor" || pathname === "/webhooks/twilio-sms-status" || pathname === "/webhooks/twilio-sms-inbound";
    if (pathname !== "/health" && !exemptFromLiveAgentGate && state.status === "ok" && supabaseReadiness.status === "ok") {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { readinessGateRequired } = require("./config/config");
        if (readinessGateRequired) {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const { supabase } = require("./lib/supabase");

          // Audit #1 (fifth pass): a PROVEN live-agent mismatch (wrong
          // version armed, drifted prompt, recording/retention violating
          // the approved policy) must stop processing too, not just
          // degrade /health and wait for the platform to remove the
          // instance. Same cached check /health uses; blocking follows
          // liveAgentStateBlocks() — mismatch or missing key immediately,
          // transient check failures only past the bounded grace window
          // (see src/lib/liveAgentConsistency.ts's header).
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const { getCachedLiveAgentConsistency, liveAgentStateBlocks } = require("./lib/liveAgentConsistency");
          const liveAgent = await getCachedLiveAgentConsistency({
            supabase,
            apiKey: process.env.ELEVENLABS_API_KEY ?? null,
          });
          if (liveAgentStateBlocks(liveAgent)) {
            request.log.error(
              { liveAgent: liveAgent.status },
              "request refused: live ElevenLabs agent state does not match the approved policy (or has been unverifiable beyond the grace window)"
            );
            await reply.code(503).send({
              status: "error",
              live_agent: liveAgent.status === "mismatch" ? "mismatch" : "error",
            });
            return reply;
          }
        }
      } catch (err) {
        // Only reachable through a partial module-load state the guards
        // above didn't already block on — an unverifiable approved-vs-
        // effective state is not one to process caller data under.
        request.log.error(
          { err: err instanceof Error ? err.message : String(err) },
          "request refused: approved-config drift gate could not run"
        );
        await reply.code(503).send({ status: "error", approved_config: "error" });
        return reply;
      }
    }
  });

  // /health is always registered, valid config or not, so a broken local
  // configuration is reachable and diagnosable instead of just refusing the
  // connection. Its response reflects configState AND a freshly re-probed
  // (cached, short TTL) Supabase connectivity check on every request, not
  // just startup-time state — see src/routes/health.ts.
  server.register(healthRoutes);

  // Guarded by the same onRequest hook above — every route registered
  // here, now or in the future, is already blocked from handling a
  // request while config is invalid or Supabase is unreachable,
  // regardless of what it does internally. See src/routes/webhooks.ts's
  // own header comment for what this route validates beyond that.
  server.register(webhookRoutes);

  // Public SMS-consent recording for the /signup opt-in form — the one
  // unauthenticated write path (see src/routes/publicConsent.ts header
  // for its containment: origin-locked CORS, strict validation, canonical
  // consent-text match, honeypot, per-IP rate limit). Behind the same
  // onRequest gates as everything else.
  server.register(publicConsentRoutes);

  // Google Voice front-door bridge (2026-09-08): answers a business's
  // dedicated Twilio number, presses "1" past Google's forwarded-call
  // prompt, and bridges the caller to that business's ElevenLabs line.
  // Twilio-signature-authenticated; tenant resolved by the called
  // number; fail-closed throughout — and behind the same onRequest
  // gates as everything else (a live-agent drift refuses these calls
  // too). See src/routes/twilioFrontdoor.ts's header.
  server.register(twilioFrontdoorRoutes);

  // Twilio SMS delivery receipts (2026-09-11): marks outbox rows
  // delivered/undelivered from the carrier's report and texts the
  // operator on the first undelivered receipt. Twilio-signature-
  // authenticated; exempt from the live-agent drift gate (see hook).
  server.register(twilioSmsStatusRoutes);

  // Twilio inbound SMS (review pass 19, #14): records STOP/START from
  // notification recipients in sms_opt_outs and texts the operator once.
  // Twilio-signature-authenticated; exempt from the drift gate (see hook).
  server.register(twilioSmsInboundRoutes);

  if (configState.status === "error") {
    // Only reachable when isLocalEnvironment is true — a deployed or
    // ambiguous environment with invalid config already exited above,
    // before the server was ever constructed. Deliberately NOT
    // process.exit()'d here: this is a developer's own machine, there's no
    // PaaS process monitor to satisfy, and staying up with /health
    // reachable makes the failure easy to inspect and iterate on locally.
    server.log.error(
      `Configuration failed to load — starting in a degraded, health-check-only state (local environment only).\n${configState.message}`
    );
  }
  if (supabaseState.status === "error") {
    // Same reasoning as above — only reachable locally. Nothing in this
    // codebase yet depends on a working Supabase client (Phase 7 builds
    // the first thing that does), so this doesn't block /health or force
    // degraded mode by itself; it's logged so the failure is visible
    // before Phase 7 code hits it as a confusing runtime error instead.
    // This reflects the startup-time check only — /health re-probes on
    // its own short TTL afterward (src/lib/supabase.ts), so this log line
    // can go stale the moment connectivity changes; it's a startup record,
    // not an ongoing status.
    server.log.error(
      `Supabase readiness check failed — continuing without a working database client (local environment only).\n${supabaseState.message}`
    );
  }
  // Future application routes that depend on `config` can register here —
  // the onRequest hook above enforces that none of them can actually handle
  // a request while configState is "error," independent of this comment.

  const port = parsePort(process.env.PORT);
  const host = "0.0.0.0";
  await server.listen({ port, host });

  // Warm the live-agent verdict right away (2026-10-09) so the first
  // health probes and webhooks after a deploy don't wait on ElevenLabs.
  // Fire-and-forget: failures are logged by the check itself and the
  // gate still awaits a fresh verdict when none exists.
  if (supabaseState.status === "ok") {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { peekLiveAgentConsistency } = require("./lib/liveAgentConsistency");
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { supabase } = require("./lib/supabase");
      peekLiveAgentConsistency({ supabase, apiKey: process.env.ELEVENLABS_API_KEY ?? null });
    } catch (err) {
      server.log.warn({ err: err instanceof Error ? err.message : String(err) }, "live-agent warm-up could not start");
    }
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
