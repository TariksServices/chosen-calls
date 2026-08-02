import { existsSync } from "node:fs";
import { resolve } from "node:path";
import dotenv from "dotenv";
import Fastify from "fastify";
import { getConfigState, getHealthResponse, healthRoutes, initializeConfig } from "./routes/health";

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

async function main(): Promise<void> {
  const isLocalEnvironment = loadLocalEnvFileIfApplicable();

  // config.ts must load and validate before anything that depends on it
  // runs. A config failure doesn't stop the process outright — see the
  // request-level guard hook below for why, and for how every route except
  // /health is actually blocked (not just left to a comment) while invalid.
  const configState = initializeConfig({ exposeDetailedErrors: isLocalEnvironment });

  const server = Fastify({ logger: true });

  // Enforced guard, not a comment: while configuration is invalid, no route
  // other than /health may run — this hook runs before any route handler,
  // on every request, regardless of what gets registered below (now or in
  // the future). A developer who adds `server.register(someNewRoute)`
  // without ever reading this file still can't bypass it, because nothing
  // here depends on them noticing a comment.
  server.addHook("onRequest", async (request, reply) => {
    const state = getConfigState();
    const pathname = request.url.split("?")[0];
    if (state.status === "error" && pathname !== "/health") {
      const { statusCode, body } = getHealthResponse(state, {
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
  });

  // /health is always registered, valid config or not, so a broken
  // configuration is reachable and diagnosable instead of just refusing the
  // connection. Its response reflects configState directly — see
  // src/routes/health.ts.
  server.register(healthRoutes);

  if (configState.status === "error") {
    server.log.error(
      `Configuration failed to load — starting in a degraded, health-check-only state.\n${configState.message}`
    );
    // Deliberately NOT process.exit()'d. This process stays up specifically
    // so /health remains reachable and reports the failure to whatever's
    // watching (a container platform's health-check/restart policy, an
    // uptime monitor, a human) — a refused connection alone doesn't explain
    // WHY the process is down.
  }
  // Future application routes that depend on `config` can register here —
  // the onRequest hook above enforces that none of them can actually handle
  // a request while configState is "error," independent of this comment.

  const port = parsePort(process.env.PORT);
  const host = "0.0.0.0";
  await server.listen({ port, host });
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
