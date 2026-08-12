/**
 * Fixed, non-env-dependent vocabulary and format rules — deliberately
 * split out of config.ts, which eagerly validates the entire deployment
 * environment at module-load time (APP_MODE/ANSWER_MODE are required with
 * no fallback and throw immediately if unset). Everything in *this* file is
 * a constant, never derived from process.env, so it's safe to import from
 * anywhere — including src/lib/postCallExtraction.ts's pure, unit-testable
 * functions — without dragging in config.ts's full env validation (and
 * without every test needing to fake an entire deployment's worth of env
 * vars just to check a phone-number regex). config.ts imports these back in
 * and re-exports them, so this split is invisible to config.ts's existing
 * callers.
 */

// Fixed vocabulary of caller categories the system ever produces (matches
// CLAUDE.md's classification list).
export const ALLOWED_CALLER_CATEGORIES = [
  "buyer",
  "seller",
  "existing_client",
  "vendor",
  "wrong_number",
  "spam",
  "unclear",
] as const;

// Fixed vocabulary of urgency labels used to flag a notification as
// high-priority. "failed_transfer" was removed — this pilot has no
// live-transfer mechanism (see ARCHITECTURE.md), so nothing can ever
// produce that event.
// bo_requested_transfer added 2026-08-12 (audit #4): resolveLeadUrgency
// already treats it as automatically high urgency, and a callback_reason
// only survives validation with independent transcript evidence — so its
// absence here meant a verified urgent claim could be silently suppressed
// by NOTIFY_ON_CATEGORIES, the exact hole urgentCategories exists to close.
export const ALLOWED_URGENT_CATEGORIES = ["existing_client_urgent", "callback_from_bo", "bo_requested_transfer"] as const;

// Mirrors leads.callback_reason's DB CHECK constraint and
// src/lib/supabase.ts's CallbackReason type exactly.
export const ALLOWED_CALLBACK_REASONS = [
  "qualified_buyer",
  "qualified_seller",
  "existing_client_urgent",
  "callback_from_bo",
  "bo_requested_transfer",
  "unclear",
] as const;

// Strict E.164: "+" then 2-15 digits, first digit non-zero. No spaces, no
// punctuation, no extensions.
export const E164_PATTERN = /^\+[1-9]\d{1,14}$/;
// Reasonable (not full-RFC) email shape check: no whitespace, one "@", a
// dotted domain on the right.
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function isValidE164PhoneNumber(value: string): boolean {
  return E164_PATTERN.test(value);
}

export function isValidEmailAddress(value: string): boolean {
  return EMAIL_PATTERN.test(value);
}

// Shows at most the final 2 characters of a value using a constant-length
// prefix, so error messages reveal neither the full value nor its length.
// The project-wide redaction policy for contact values (phone numbers,
// email addresses) in diagnostics that can land in startup failures and
// deployment logs — config.ts and notificationProviders.ts both use it.
export function redactLast2(value: string): string {
  if (value.length === 0) return "(empty)";
  if (value.length <= 2) return "**";
  return `**${value.slice(-2)}`;
}
