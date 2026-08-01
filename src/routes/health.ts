import type { FastifyInstance } from "fastify";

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

// Pure and synchronous, so it's testable with a fabricated ConfigState and
// no running server or HTTP request required. The HTTP response never
// includes the raw exception message unless exposeDetailedErrors is true —
// no internal paths, env var names, approval state, or fingerprint values
// leak over the network in staging/production. The full message is always
// logged server-side by the caller (see src/index.ts), regardless of what's
// returned here.
export function getHealthResponse(
  state: ConfigState,
  options: { exposeDetailedErrors: boolean }
): { statusCode: number; body: Record<string, unknown> } {
  const timestamp = new Date().toISOString();
  if (state.status === "ok") {
    return { statusCode: 200, body: { status: "ok", config: "valid", timestamp } };
  }
  const body: Record<string, unknown> = { status: "error", config: "invalid", timestamp };
  if (options.exposeDetailedErrors) {
    body.message = state.message;
  }
  return { statusCode: 503, body };
}

export async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get("/health", async (_request, reply) => {
    const { statusCode, body } = getHealthResponse(configState, {
      exposeDetailedErrors: detailedErrorsAllowed,
    });
    reply.code(statusCode);
    return body;
  });
}
