/**
 * Print the production readiness fingerprint for the CURRENT repo + local
 * env (2026-09-15, after the outage this prevents).
 *
 * The fingerprint covers the agent prompt files, greeting, hours,
 * notification rules, qualification rules, recording/retention choices
 * and the FAQ set. In staging/production EVERY service (web + all crons)
 * refuses to start until READINESS_APPROVED_FINGERPRINT equals it. So:
 * after any prompt/FAQ/config change, run this, set the printed value in
 * Render (the checkmate-backend-env group, plus any per-service
 * override), THEN push. Pushing first fails every deploy while the
 * previous instance is already reporting drift — 502 for callers.
 *
 * The value is an HMAC keyed by READINESS_FINGERPRINT_HMAC_KEY: the local
 * key must be the same as Render's or the printed value is wrong. The
 * script refuses to print a value computed with the development
 * fallback key.
 *
 * Usage: npm run readiness:fingerprint
 */

import "dotenv/config";

async function main(): Promise<void> {
  const key = (process.env.READINESS_FINGERPRINT_HMAC_KEY ?? "").trim();
  if (key === "") {
    console.error("READINESS_FINGERPRINT_HMAC_KEY is blank locally — the fingerprint would be computed with the development fallback key and would NOT match Render. Put the real key in .env (same value as the Render env group) and re-run.");
    process.exit(1);
  }
  const { computedReadinessFingerprint } = await import("../src/config/config");
  console.log(computedReadinessFingerprint);
  console.error("Set READINESS_APPROVED_FINGERPRINT to this value on Render (env group checkmate-backend-env AND any per-service override) BEFORE pushing the change that produced it.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
