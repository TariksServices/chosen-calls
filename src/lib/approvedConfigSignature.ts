/**
 * Per-business signed approved configs — the multi-tenant replacement
 * for the env<->DB comparison in configDbConsistency.ts (which required
 * EXACTLY ONE businesses row and globally failed every enforcement
 * point the moment a second row existed).
 *
 * Model: each businesses row carries approved_config_signature =
 * HMAC-SHA256 over its security-critical fields, keyed by the env-only
 * APPROVED_CONFIG_HMAC_KEY. The two-domain integrity property of the
 * old gate is preserved per business: forging a signature needs the env
 * key; retargeting a recipient needs a DB write that instantly
 * invalidates the existing signature (both in verification here and via
 * the businesses_covered_change_clears_signature trigger,
 * 20260825100000). Verification happens at use time — webhook
 * processing, notification send, reconciliation — and an invalid or
 * unsigned business fail-closes ALONE. There is no global 503 anymore;
 * the only whole-service failure left is a missing/invalid HMAC key in
 * a gated environment, refused at startup.
 *
 * The operator arms a business with `npm run approve:business -- <id>`,
 * which is the sign-off step of client onboarding.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

// The covered fields, in canonical order. Adding a security-critical
// column to businesses REQUIRES adding it here (and re-approving every
// business) — the drill script and unit tests pin this list.
export const APPROVED_CONFIG_SIGNED_FIELDS = [
  "greeting",
  "notification_recipient_phone",
  "notification_recipient_email",
  "notification_channels",
  "store_transcripts",
  "store_recordings",
  "store_summaries",
  "data_retention_days",
  "identifies_as_automated_assistant",
  "required_automated_disclosure_phrase",
  "calls_recorded",
  "recording_legal_review_confirmed",
  // Routing fields (review pass 14, 2026-09-09): without these a
  // database-only writer could re-point a tenant's agent_id — another
  // tenant's calls landing in this row, texted to its still-validly-
  // signed recipients — or bless any agent version without touching a
  // signed column. Arming a version therefore re-signs
  // (src/lib/armAgentVersion.ts is the only sanctioned writer).
  "agent_id",
  "approved_agent_version_id",
  "approved_agent_environment",
  // Review pass 17 (2026-09-13): the previous approved version and the
  // arm time (finding 1 — accepted for conversations that started before
  // the arm; unsigned they would let a database-only writer bless any
  // old version), and BOTH numbers a call rides on (finding 6 — the
  // front-door number resolves the tenant, phone_number is the line it
  // is bridged to; re-pointing either routes one tenant's callers into
  // another tenant's agent and data). The front-door route verifies the
  // signature before bridging.
  "previous_approved_agent_version_id",
  "approved_agent_version_armed_at",
  "frontdoor_number",
  "phone_number",
] as const;

export type SignableBusinessRow = {
  business_id: string;
  greeting: string | null;
  notification_recipient_phone: string | null;
  notification_recipient_email: string | null;
  notification_channels: string[] | null;
  store_transcripts: boolean | null;
  store_recordings: boolean | null;
  store_summaries: boolean | null;
  data_retention_days: number | null;
  identifies_as_automated_assistant: boolean | null;
  required_automated_disclosure_phrase: string | null;
  calls_recorded: boolean | null;
  recording_legal_review_confirmed: boolean | null;
  agent_id: string | null;
  approved_agent_version_id: string | null;
  approved_agent_environment: string | null;
  previous_approved_agent_version_id: string | null;
  approved_agent_version_armed_at: string | null;
  frontdoor_number: string | null;
  phone_number: string | null;
};

export type SignedBusinessRow = SignableBusinessRow & {
  approved_config_signature: string | null;
};

// Exactly the columns verification needs — use in every .select() that
// feeds verifyBusinessSignature so call sites can't drift.
export const SIGNED_BUSINESS_SELECT =
  "business_id, greeting, notification_recipient_phone, notification_recipient_email, notification_channels, store_transcripts, store_recordings, store_summaries, data_retention_days, identifies_as_automated_assistant, required_automated_disclosure_phrase, calls_recorded, recording_legal_review_confirmed, agent_id, approved_agent_version_id, approved_agent_environment, previous_approved_agent_version_id, approved_agent_version_armed_at, frontdoor_number, phone_number, approved_config_signature";

// JSON-encoded, deliberately: naive string concatenation would let a
// crafted field VALUE containing "|field=" shift bytes across field
// boundaries so two different rows canonicalize identically (classic
// HMAC canonicalization ambiguity). JSON.stringify quotes and escapes
// every value, making each field's contribution unambiguous.
function canonicalValue(field: string, value: unknown): string {
  if (value === undefined) return "null";
  // Timestamps are signed in one canonical rendering: the value we write
  // ("2026-09-13T10:01:00.000Z") and the value PostgREST reads back
  // ("2026-09-13T10:01:00+00:00") are the same instant in different
  // spellings; signing the raw string would invalidate every arm on
  // read-back. Millisecond precision is what the writer produces.
  if (field.endsWith("_at") && typeof value === "string") {
    const ms = Date.parse(value);
    return JSON.stringify(Number.isFinite(ms) ? new Date(ms).toISOString() : value);
  }
  return JSON.stringify(value);
}

// business_id is bound into the digest so a signature can never be
// copied from one business's row onto another's.
export function computeApprovedConfigSignature(row: SignableBusinessRow, hmacKey: string): string {
  const parts = [`business_id=${row.business_id}`];
  for (const field of APPROVED_CONFIG_SIGNED_FIELDS) {
    parts.push(`${field}=${canonicalValue(field, row[field])}`);
  }
  return createHmac("sha256", hmacKey).update(parts.join("|"), "utf8").digest("hex");
}

export type SignatureVerdict = { ok: true } | { ok: false; reason: "unsigned" | "invalid" };

export function verifyBusinessSignature(row: SignedBusinessRow, hmacKey: string): SignatureVerdict {
  const stored = row.approved_config_signature;
  if (typeof stored !== "string" || stored.length === 0) {
    return { ok: false, reason: "unsigned" };
  }
  const expected = computeApprovedConfigSignature(row, hmacKey);
  const a = Buffer.from(stored, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: "invalid" };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Key handling — same rigor as READINESS_FINGERPRINT_HMAC_KEY: gated
// environments require real key material; development/test use a fixed
// non-secret fallback for reproducibility.
// ---------------------------------------------------------------------------

const HEX64 = /^[0-9a-fA-F]{64}$/;

function isValidBase64WithMinBytes(value: string, minBytes: number): boolean {
  if (value.length === 0 || value.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return false;
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) return false;
  return decoded.length >= minBytes;
}

function looksObviouslyWeak(raw: string): boolean {
  const value = raw.toLowerCase();
  for (let period = 1; period <= Math.floor(value.length / 2); period++) {
    if (value.length % period !== 0) continue;
    if (value.slice(0, period).repeat(value.length / period) === value) return true;
  }
  return false;
}

export const DEVELOPMENT_FALLBACK_HMAC_KEY = "development-only-approved-config-key";

// For OPERATOR SCRIPTS (approve, arm, every update-agent-*): the same
// key resolution, plus a refusal to use the development fallback against
// any database that is not local (review pass 16, #5). The scripts run
// from a laptop whose .env says APP_MODE=development; with the key line
// blank or stale they would otherwise sign the LIVE businesses row with
// the public constant, print SIGNED, and Render (real key) would then
// fail-close that tenant — with nothing in the output telling the two
// keys apart.
export function getOperatorScriptHmacKey(env: NodeJS.ProcessEnv = process.env): string {
  const key = getApprovedConfigHmacKey(env);
  const supabaseUrl = (env.SUPABASE_URL ?? "").trim().toLowerCase();
  const local = /^https?:\/\/(localhost|127\.0\.0\.1|host\.docker\.internal)(:|\/|$)/.test(supabaseUrl);
  if (key === DEVELOPMENT_FALLBACK_HMAC_KEY && !local) {
    throw new Error(
      "APPROVED_CONFIG_HMAC_KEY is blank and SUPABASE_URL is not a local database — refusing to sign a real businesses row with the development fallback key (it would print SIGNED and the deployed service would then reject that business as invalid). Put the real key in .env."
    );
  }
  return key;
}

export function getApprovedConfigHmacKey(env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env.APPROVED_CONFIG_HMAC_KEY ?? "").trim();
  // Lower-cased exactly like src/config/config.ts and src/index.ts
  // (review pass 15): "Production" must gate here too, or a capitalised
  // APP_MODE would run the fully gated app on the public dev key below.
  const appMode = (env.APP_MODE ?? "").trim().toLowerCase();
  const gated = appMode === "staging" || appMode === "production";
  if (raw === "") {
    if (!gated) {
      return DEVELOPMENT_FALLBACK_HMAC_KEY;
    }
    throw new Error(
      "APPROVED_CONFIG_HMAC_KEY is required in staging/production — generate with `openssl rand -hex 32`. Without it no business signature can be verified, so nothing may process."
    );
  }
  if (!(HEX64.test(raw) || isValidBase64WithMinBytes(raw, 32)) || looksObviouslyWeak(raw)) {
    throw new Error(
      "Invalid APPROVED_CONFIG_HMAC_KEY: must be 64 hex characters or base64 decoding to at least 32 bytes, and not an obvious placeholder. Generate with `openssl rand -hex 32`."
    );
  }
  return raw;
}
